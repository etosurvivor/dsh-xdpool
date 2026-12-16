/**
 * 玻尔·科学空间 as a host adapter.
 *
 * Registered through `ctx.llm.registerAdapter`, because the picker reads that
 * registry and nothing else. The credential is the local desktop client's own
 * login state, re-read on every call — this plugin neither stores nor refreshes
 * it, so signing out of the client removes the channel's models on the next
 * listing.
 *
 * @module dsh-xdpool/bohrium-host-adapter
 */
import { randomUUID } from 'node:crypto'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  ToolCallId,
  type FinishReason,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  BOHRIUM_PROVIDER_ID,
  BOHRIUM_PROVIDER_NAME,
  bohriumModelDisplayName,
  type BohriumModel,
} from './bohrium-protocol.ts'
import { readBohriumSession, type BohriumLocalSession } from './bohrium-local-session.ts'
import { bohriumCatalog, bohriumChatStream, type BohriumMessage, type BohriumTool } from './bohrium-upstream.ts'
import type { TokenUsage, UsageRecorder } from './stats.ts'

/** The output ceiling when the catalogue does not publish one. */
const DEFAULT_MAX_OUTPUT = 32_000

/** How long a live catalogue read stays usable. */
const CATALOG_TTL_MS = 5 * 60_000

/** The ladder's display names. */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
}

export interface BohriumHostAdapterOptions {
  /** Read the local client session per call; absent means "use real storage". */
  session?: () => BohriumLocalSession | undefined
  /** Attachments service for image input; resolved lazily so the adapter carries no service. */
  attachments?: () => { readImage: (ref: unknown, signal?: AbortSignal) => Promise<{ data: Uint8Array; ref: { mediaType: string } }> } | undefined
  /** The plugin's usage ledger, so Bohrium calls appear under the `bohrium` channel. */
  usage?: Pick<UsageRecorder, 'record'> | undefined
}

/** Normalize one tool call block into the OpenAI wire shape. */
function toolCallOf(block: Record<string, unknown>): { id: string; type: 'function'; function: { name: string; arguments: string } }[] {
  if (block['type'] !== 'tool-call') return []
  return [{
    id: typeof block['id'] === 'string' && block['id'] !== '' ? block['id'] : 'call_0',
    type: 'function',
    function: {
      name: typeof block['name'] === 'string' ? block['name'] : '',
      arguments: typeof block['arguments'] === 'string' ? block['arguments'] : '{}',
    },
  }]
}

/**
 * One message's content as OpenAI accepts it.
 *
 * Images become data URLs through the attachment store. A block the provider
 * cannot take is refused rather than dropped: pretending the model saw a
 * picture it never received is the one outcome worse than an error.
 */
function contentOf(content: unknown, images: ReadonlyMap<string, string>): string | Record<string, unknown>[] {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: Record<string, unknown>[] = []
  for (const raw of content) {
    if (raw === null || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
      parts.push({ type: 'text', text: block['text'] })
      continue
    }
    if (block['type'] === 'image') {
      const attachment = block['attachment']
      const id = attachment !== null && typeof attachment === 'object'
        ? String((attachment as Record<string, unknown>)['attachmentId'] ?? '')
        : ''
      const url = images.get(id)
      if (url !== undefined) parts.push({ type: 'image_url', image_url: { url } })
      continue
    }
    if (block['type'] === 'tool-result' && Array.isArray(block['content'])) {
      for (const inner of block['content'] as unknown[]) {
        if (inner !== null && typeof inner === 'object'
          && (inner as Record<string, unknown>)['type'] === 'text'
          && typeof (inner as Record<string, unknown>)['text'] === 'string') {
          parts.push({ type: 'text', text: (inner as Record<string, unknown>)['text'] as string })
        }
      }
    }
  }
  return parts.length > 0 ? parts : ''
}

/** Normalize one host message into the OpenAI wire shape. */
function messageOf(message: unknown, images: ReadonlyMap<string, string>): BohriumMessage | undefined {
  if (message === null || typeof message !== 'object') return undefined
  const record = message as Record<string, unknown>
  const role = typeof record['role'] === 'string' ? record['role'].toLowerCase() : ''
  if (role === 'tool') {
    const callId = typeof record['toolCallId'] === 'string' ? record['toolCallId'] : ''
    return {
      role: 'tool',
      ...(callId === '' ? {} : { tool_call_id: callId }),
      content: contentOf(record['content'], images),
    }
  }
  if (role === 'assistant' || role === 'model') {
    const blocks = Array.isArray(record['content']) ? record['content'] as unknown[] : []
    const text = blocks
      .flatMap(block => block !== null && typeof block === 'object'
        && (block as Record<string, unknown>)['type'] === 'text'
        && typeof (block as Record<string, unknown>)['text'] === 'string'
        ? [(block as Record<string, unknown>)['text'] as string] : [])
      .join('')
    const calls = blocks.flatMap(block => block !== null && typeof block === 'object'
      ? toolCallOf(block as Record<string, unknown>)
      : [])
    return {
      role: 'assistant',
      content: text === '' && calls.length > 0 ? null : text,
      ...(calls.length === 0 ? {} : { tool_calls: calls }),
    }
  }
  return { role: 'user', content: contentOf(record['content'], images) }
}

/** Collect every image attachment named by the messages. */
function imageRefsOf(messages: GenerateOptions['messages']): Map<string, unknown> {
  const refs = new Map<string, unknown>()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type !== 'image' || block.offloaded === true) continue
      const id = String(block.attachment.attachmentId)
      if (!refs.has(id)) refs.set(id, block.attachment)
    }
  }
  return refs
}

/** The system prompt at the head of the conversation, split out for `options.system`. */
function splitSystem(options: GenerateOptions): { system: string; messages: GenerateOptions['messages'] } {
  const parts = [options.system ?? '']
  let end = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    parts.push(message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
    end += 1
  }
  return {
    system: parts.filter(part => part !== '').join('\n\n'),
    messages: options.messages.slice(end),
  }
}

/** Whether a model accepts images. An unknown model is given the benefit of the doubt. */
function acceptsImages(model: BohriumModel | undefined): boolean {
  return model === undefined || model.input.includes('image')
}

export class BohriumHostAdapter extends LlmAdapter {
  private readonly options: BohriumHostAdapterOptions
  private models: readonly BohriumModel[] = []
  private modelsAt = 0
  private modelsFor: string | undefined
  private readonly onSession = (): BohriumLocalSession | undefined =>
    this.options.session === undefined ? readBohriumSession() : this.options.session()

  constructor(options: BohriumHostAdapterOptions = {}) {
    super()
    this.options = options
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: BOHRIUM_PROVIDER_ID, name: BOHRIUM_PROVIDER_NAME }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const session = this.onSession()
    if (session === undefined || session.token === '') return []
    await this.refresh(session)
    return this.models.map(model => this.describe(model))
  }

  override async resolveModel(_provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const known = this.models.find(row => row.id === model)
    if (known !== undefined) return this.describe(known)
    // The live catalogue may not have been read yet (a direct call before the
    // picker listed it). Read it once rather than describing an unknown shape.
    const session = this.onSession()
    if (session !== undefined) await this.refresh(session)
    const fresh = this.models.find(row => row.id === model)
    if (fresh !== undefined) return this.describe(fresh)
    return this.describe({
      id: model, name: model, contextWindow: 128_000, input: ['text'], efforts: [],
      sortOrder: 1000,
    })
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    return { model: resolved, stream: (streamOptions: GenerateOptions) => this.stream(streamOptions) }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const session = this.onSession()
    if (session === undefined || session.token === '') {
      throw new LlmError('本机玻尔·科学空间还没有登录，或登录已过期。请先在该客户端登录。', 'auth')
    }
    const modelId = typeof options['model'] === 'string' ? options['model'] : ''
    if (modelId === '') throw new LlmError('这条请求没有指定模型', 'invalid')
    const signal = options.signal instanceof AbortSignal ? options.signal : new AbortController().signal

    /** One ledger entry per physical call, filed under the `bohrium` channel. */
    const turnId = randomUUID()
    let usageTotal: TokenUsage | undefined
    let ok = false
    try {
      for await (const chunk of this.turn(options, session, modelId, signal)) {
        if (chunk.type === 'usage') {
          usageTotal = {
            inputTokens: chunk.usage.inputTokens,
            outputTokens: chunk.usage.outputTokens,
            reasoningTokens: chunk.usage.reasoningTokens ?? 0,
            cachedTokens: chunk.usage.cacheReadTokens ?? 0,
          }
        }
        if (chunk.type === 'finish') ok = chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted'
        yield chunk
      }
    } finally {
      this.options.usage?.record({
        channel: BOHRIUM_PROVIDER_ID,
        region: '',
        model: modelId,
        ...(session.userId === undefined ? {} : { account: session.userId }),
        turnId,
        at: Date.now(),
        ok,
        ...(usageTotal === undefined ? {} : { usage: usageTotal }),
      })
    }
  }

  /** One turn, translated onto the harness stream protocol. */
  private async *turn(
    options: GenerateOptions,
    session: BohriumLocalSession,
    modelId: string,
    signal: AbortSignal,
  ): AsyncGenerator<StreamChunk> {
    if (this.models.length === 0) await this.refresh(session)
    const model = this.models.find(row => row.id === modelId)

    const { system, messages: hostMessages } = splitSystem(options)
    const refs = imageRefsOf(options.messages)
    if (refs.size > 0 && !acceptsImages(model)) {
      throw new LlmError(`${modelId} 只接受文本，这条请求带了图片`, 'invalid')
    }
    const images = new Map<string, string>()
    if (refs.size > 0) {
      const attachments = this.options.attachments?.()
      if (attachments === undefined) {
        throw new LlmError('这条请求带了图片，但本机没有可用的附件服务', 'invalid')
      }
      for (const [id, ref] of refs) {
        const stored = await attachments.readImage(ref, signal)
        images.set(id, `data:${stored.ref.mediaType};base64,${Buffer.from(stored.data).toString('base64')}`)
      }
    }
    const wire: BohriumMessage[] = []
    for (const message of hostMessages) {
      const converted = messageOf(message, images)
      if (converted !== undefined) wire.push(converted)
    }
    const tools: BohriumTool[] = (options.tools ?? []).map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
    const requested = options.reasoningEffort
    const effort = typeof requested === 'string' && requested !== ''
      ? this.effortFor(requested, model)
      : undefined

    let textBlock: { index: number; text: string } | undefined
    let reasoningBlock: { index: number; text: string } | undefined
    const toolBlocks = new Map<number, { index: number; id: string; name: string; arguments: string }>()
    let nextIndex = 0
    let finishReason: string | undefined
    let sawUsage = false
    let sawOutput = false

    const stream = bohriumChatStream({
      token: session.token,
      model: modelId,
      messages: wire,
      ...(system === '' ? {} : { system }),
      ...(tools.length === 0 ? {} : { tools }),
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(options.stop === undefined ? {} : { stop: options.stop }),
      signal,
    })

    try {
      for await (const event of stream) {
        if (event.type === 'text') {
          sawOutput = true
          if (textBlock === undefined) {
            textBlock = { index: nextIndex++, text: '' }
            yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
          }
          textBlock.text += event.text
          yield { type: 'text-delta', index: textBlock.index, text: event.text }
        } else if (event.type === 'reasoning') {
          sawOutput = true
          if (reasoningBlock === undefined) {
            reasoningBlock = { index: nextIndex++, text: '' }
            yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
          }
          reasoningBlock.text += event.text
          yield { type: 'reasoning-delta', index: reasoningBlock.index, text: event.text }
        } else if (event.type === 'tool-call') {
          sawOutput = true
          let block = toolBlocks.get(event.index)
          if (block === undefined) {
            block = {
              index: nextIndex++,
              id: event.id ?? `call_${String(event.index)}`,
              name: event.name ?? '',
              arguments: '',
            }
            toolBlocks.set(event.index, block)
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
          }
          if (event.id !== undefined && event.id !== '') block.id = event.id
          if (event.name !== undefined && event.name !== '') block.name = event.name
          block.arguments += event.argumentsDelta
          yield {
            type: 'tool-call-delta',
            index: block.index,
            id: ToolCallId(block.id),
            ...(event.name === undefined ? {} : { name: event.name }),
            argumentsDelta: event.argumentsDelta,
          }
        } else if (event.type === 'usage') {
          sawUsage = true
          yield {
            type: 'usage',
            usage: {
              inputTokens: Math.max(0, event.usage.input - event.usage.cached),
              outputTokens: event.usage.output,
              ...(event.usage.total === undefined ? {} : { totalTokens: event.usage.total }),
              ...(event.usage.cached > 0 ? { cacheReadTokens: event.usage.cached } : {}),
              ...(event.usage.reasoning > 0 ? { reasoningTokens: event.usage.reasoning } : {}),
            },
          }
        } else {
          finishReason = event.reason
        }
      }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      const status = typeof (error as { status?: unknown } | null)?.status === 'number'
        ? (error as { status: number }).status
        : undefined
      const message = error instanceof Error ? error.message : String(error)
      if (status === 401 || status === 403) {
        // A dead local session gets the action the user can actually take.
        throw new LlmError(`玻尔·科学空间的登录已失效，请在客户端重新登录：${message}`, 'AUTH', { status })
      }
      const code = status === 429 ? 'RATE_LIMIT' : status === 400 ? 'INVALID_REQUEST' : 'UPSTREAM'
      throw new LlmError(message, code, status === undefined ? undefined : { status })
    }

    for (const block of toolBlocks.values()) {
      yield {
        type: 'block-end',
        index: block.index,
        block: { type: 'tool-call', id: ToolCallId(block.id), name: block.name, arguments: block.arguments },
      }
    }
    if (textBlock !== undefined) {
      yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    }
    if (reasoningBlock !== undefined) {
      yield {
        type: 'block-end',
        index: reasoningBlock.index,
        block: { type: 'reasoning', text: reasoningBlock.text },
      }
    }

    const reason: FinishReason = finishReason === 'length'
      ? { kind: 'max-tokens' }
      : finishReason === 'content_filter'
        ? { kind: 'stop' }
        : toolBlocks.size > 0 || finishReason === 'tool_calls'
          ? { kind: 'tool-calls' }
          : { kind: 'stop' }
    if (!sawOutput && !sawUsage && finishReason === undefined) {
      throw new LlmError('玻尔·科学空间没有返回任何内容', 'EMPTY_RESPONSE')
    }
    yield { type: 'finish', reason }
  }

  /** Read the live catalogue at most once per TTL per account. */
  private async refresh(session: BohriumLocalSession): Promise<void> {
    const account = session.userId ?? session.token
    if (this.modelsFor === account && this.models.length > 0 && Date.now() - this.modelsAt < CATALOG_TTL_MS) return
    const live = await bohriumCatalog(session.token)
    if (live.models.length > 0) {
      this.models = live.models
      this.modelsFor = account
      this.modelsAt = Date.now()
    }
  }

  /** Validate the requested effort against the model's ladder when it declares one. */
  private effortFor(requested: string, model: BohriumModel | undefined): string | undefined {
    const efforts = model?.efforts ?? []
    if (efforts.length === 0) return requested
    if (efforts.includes(requested)) return requested
    return model?.defaultEffort ?? efforts[efforts.length - 1]
  }

  /** Everything the picker shows for one model. */
  private describe(model: BohriumModel): LlmResolvedModelInfo {
    const efforts = model.efforts
    return {
      provider: BOHRIUM_PROVIDER_ID,
      id: model.id,
      name: bohriumModelDisplayName(model),
      ...(model.description === undefined ? {} : { description: model.description }),
      inputModalities: model.input.includes('image') ? ['text', 'image'] : ['text'],
      defaultMaxTokens: model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT,
      context: { contextWindow: model.contextWindow },
      ...(efforts.length === 0
        ? {}
        : {
          reasoning: {
            efforts: efforts.map(effort => ({
              id: ReasoningEffortId(effort),
              name: EFFORT_LABELS[effort] ?? effort,
            })),
            ...(model.defaultEffort === undefined
              ? {}
              : { defaultEffort: ReasoningEffortId(model.defaultEffort) }),
          },
        }),
    }
  }
}
