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
import { bohriumCatalog } from './bohrium-upstream.ts'
import { discoverBohriumHost, streamBohriumTurn, BohriumHostError } from './bohrium-host-bridge.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  /** The plugin's usage ledger, so Bohrium calls appear under the `bohrium` channel. */
  usage?: Pick<UsageRecorder, 'record'> | undefined
  /** The host bridge; absent means "discover and drive the real client". */
  bridge?: {
    discover: (signal?: AbortSignal) => Promise<import('./bohrium-host-bridge.ts').BohriumHostEndpoint | undefined>
    run: (input: import('./bohrium-host-bridge.ts').BohriumRunInput) => AsyncIterable<import('./bohrium-host-bridge.ts').BohriumStreamEvent>
  } | undefined
}

/** One content block as plain text, whether it is raw or already split. */
function blockText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const raw of content) {
    if (raw === null || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if (block['type'] === 'text' && typeof block['text'] === 'string') out.push(block['text'])
    else if (block['type'] === 'reasoning' && typeof block['text'] === 'string') out.push(`[思考] ${block['text']}`)
    else if (block['type'] === 'tool-call') {
      out.push(`[调用工具 ${String(block['name'] ?? '')}] ${String(block['arguments'] ?? '')}`)
    } else if (block['type'] === 'tool-result') out.push(blockText(block['content']))
    else if (block['type'] === 'image') out.push('[图片]')
  }
  return out.join('\n')
}

/**
 * Flatten the conversation into one model-facing prompt.
 *
 * The Brain host takes a single user turn, so the whole history is rendered as
 * a transcript. System text leads, then each turn is labelled; images become a
 * literal `[图片]` marker because a fresh run has no attachment channel.
 */
function flattenPrompt(options: GenerateOptions): string {
  const lines: string[] = []
  const system = options.system ?? ''
  if (system !== '') lines.push(`[系统指令]\n${system}`)
  for (const message of options.messages) {
    const role = typeof message.role === 'string' ? message.role : 'user'
    if (role === 'system') {
      const text = blockText(message.content)
      if (text !== '') lines.push(`[系统指令]\n${text}`)
      continue
    }
    const label = role === 'assistant' ? '助手' : role === 'tool' ? '工具结果' : '用户'
    const text = blockText(message.content)
    if (text !== '') lines.push(`[${label}]\n${text}`)
  }
  return lines.join('\n\n')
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

  /**
   * One turn, answered by the local desktop client's Brain host.
   *
   * The client exposes no OpenAI endpoint to other processes — each model call
   * needs an `x-scix-execution` context whose generation the server issues per
   * active run. The host bridge mints one for a dedicated session and drives a
   * real run, which is the only path that yields a genuine reply. Its answer is
   * replayed as the usual stream blocks so the picker and transcript look like
   * any other channel.
   */
  private async *turn(
    options: GenerateOptions,
    session: BohriumLocalSession,
    modelId: string,
    signal: AbortSignal,
  ): AsyncGenerator<StreamChunk> {
    if (this.models.length === 0) await this.refresh(session)
    const model = this.models.find(row => row.id === modelId)
    if (imageRefsOf(options.messages).size > 0 && !acceptsImages(model)) {
      throw new LlmError(`${modelId} 只接受文本，这条请求带了图片`, 'invalid')
    }

    const bridge = this.options.bridge ?? { discover: discoverBohriumHost, run: streamBohriumTurn }
    const endpoint = await bridge.discover(signal)
    if (endpoint === undefined) {
      throw new LlmError('没有找到本机正在运行的玻尔·科学空间客户端，请先打开并登录。', 'auth')
    }

    const scratch = mkdtempSync(join(tmpdir(), 'dsh-bohrium-'))
    let textIndex: number | undefined
    let reasoningIndex: number | undefined
    let nextIndex = 0
    let sawText = false
    let usageTotal: TokenUsage | undefined
    try {
      for await (const event of bridge.run({
        endpoint,
        modelOptionId: `scix/${modelId}`,
        text: flattenPrompt(options),
        executionRoot: scratch,
        signal,
        ...(options.maxTokens === undefined ? {} : { timeoutMs: Math.max(120_000, options.maxTokens * 40) }),
      })) {
        if (event.type === 'reasoning') {
          if (reasoningIndex === undefined) {
            reasoningIndex = nextIndex++
            yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
          }
          yield { type: 'reasoning-delta', index: reasoningIndex, text: event.delta }
        } else if (event.type === 'text') {
          sawText = true
          if (textIndex === undefined) {
            textIndex = nextIndex++
            yield { type: 'block-start', index: textIndex, blockType: 'text' }
          }
          yield { type: 'text-delta', index: textIndex, text: event.delta }
        } else if (event.type === 'usage') {
          usageTotal = {
            inputTokens: Math.max(0, event.usage.inputTokens - event.usage.cachedTokens),
            outputTokens: event.usage.outputTokens,
            cachedTokens: event.usage.cachedTokens,
            reasoningTokens: event.usage.reasoningTokens,
          }
        }
      }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      const status = error instanceof BohriumHostError ? error.status : undefined
      const message = error instanceof Error ? error.message : String(error)
      if (status === 401 || status === 403 || status === 409) {
        throw new LlmError(`玻尔·科学空间的本机会话不可用，请在客户端确认已登录：${message}`, 'AUTH', status === undefined ? undefined : { status })
      }
      const code = status === 429 ? 'RATE_LIMIT' : status === 504 ? 'TIMEOUT' : status === 400 ? 'INVALID_REQUEST' : 'UPSTREAM'
      throw new LlmError(message, code, status === undefined ? undefined : { status })
    }

    if (!sawText) throw new LlmError('玻尔·科学空间没有返回任何内容', 'EMPTY_RESPONSE')
    if (textIndex !== undefined) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: '' } }
    if (reasoningIndex !== undefined) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: '' } }
    if (usageTotal !== undefined) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: usageTotal.inputTokens,
          outputTokens: usageTotal.outputTokens,
          ...(usageTotal.cachedTokens > 0 ? { cacheReadTokens: usageTotal.cachedTokens } : {}),
          ...(usageTotal.reasoningTokens > 0 ? { reasoningTokens: usageTotal.reasoningTokens } : {}),
        },
      }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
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
