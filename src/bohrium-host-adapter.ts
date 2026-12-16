/**
 * 玻尔·科学空间 as a host adapter.
 *
 * Registered through `ctx.llm.registerAdapter`, because the picker reads that
 * registry and nothing else. The credential is a Bohrium AccessKey the user
 * pasted into the channel card; the adapter re-reads the store per call, so
 * adding or removing a key shows up on the next model listing without a restart.
 *
 * DeepSeek is served by the platform's own `crayfish` agent, whose published
 * options are `1` = deepseek-V4-pro and `2` = deepseek-V4-flash. The adapter
 * resolves a picker model id to that option id, streams the reply through the
 * official OpenAPI, and records one usage ledger entry per physical call.
 *
 * @module dsh-xdpool/bohrium-host-adapter
 */
import { randomUUID } from 'node:crypto'
import {
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  BOHRIUM_DEFAULT_CONTEXT,
  BOHRIUM_DEFAULT_MAX_OUTPUT,
  BOHRIUM_PROVIDER_ID,
  BOHRIUM_PROVIDER_NAME,
  bohriumModelDisplayName,
  type BohriumCredential,
  type BohriumModel,
} from './bohrium-protocol.ts'
import { defaultBohriumCredential, readBohriumCredentials } from './bohrium-store.ts'
import {
  bohriumOpenApiCatalog,
  streamBohriumOpenApi,
  BohriumOpenApiError,
  type BohriumImageInput,
} from './bohrium-openapi.ts'
import type { TokenUsage, UsageRecorder } from './stats.ts'

/** How long a live catalogue read stays usable. */
const CATALOG_TTL_MS = 5 * 60_000

/** The context provider interface the adapter reads for image bytes. */
export interface BohriumAttachmentReader {
  readImage: (ref: { attachmentId: unknown }) => Promise<{ data: Uint8Array; ref: { mediaType: string; name?: string } }>
}

export interface BohriumHostAdapterOptions {
  /** Read the stored credential per call; absent means "read the store". */
  credential?: () => Promise<BohriumCredential | undefined>
  /** All stored credentials, for the catalogue's account cache key. */
  credentials?: () => Promise<readonly BohriumCredential[]>
  /** The plugin's usage ledger, so Bohrium calls appear under the `bohrium` channel. */
  usage?: Pick<UsageRecorder, 'record'> | undefined
  /** The host attachment store, used to read image bytes for an image turn. */
  attachments?: () => BohriumAttachmentReader | undefined
  /** Test seam: the stream implementation. */
  stream?: typeof streamBohriumOpenApi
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
 * The agent platform takes a single text turn per run, so the whole history is
 * rendered as a transcript. System text leads, then each turn is labelled.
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

/** Collect the durable image references a request carries. */
function imageRefsOf(messages: GenerateOptions['messages']): { attachmentId: unknown }[] {
  const refs: { attachmentId: unknown }[] = []
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type !== 'image' || block.offloaded === true) continue
      refs.push(block.attachment)
    }
  }
  return refs
}

/** The file extension for an image media type, so the workspace keeps it. */
function extensionOf(mediaType: string): string {
  if (mediaType === 'image/jpeg') return '.jpg'
  if (mediaType === 'image/webp') return '.webp'
  if (mediaType === 'image/gif') return '.gif'
  return '.png'
}

/** A safe workspace file name for one attached image. */
function imageFileName(mediaType: string, name: string | undefined, id: unknown): string {
  const base = (name === undefined || name === '' ? String(id) : name)
    .replace(/[^a-zA-Z0-9._-]+/gu, '-')
    .replace(/^[-.]+/u, '')
  const extension = extensionOf(mediaType)
  return base.toLowerCase().endsWith(extension) ? base : `${base}${extension}`
}

export class BohriumHostAdapter extends LlmAdapter {
  private readonly options: BohriumHostAdapterOptions
  private models: readonly BohriumModel[] = []
  private modelsAt = 0
  private modelsFor: string | undefined
  private readonly onCredential = (): Promise<BohriumCredential | undefined> =>
    this.options.credential === undefined ? defaultBohriumCredential() : this.options.credential()
  private readonly onCredentials = (): Promise<readonly BohriumCredential[]> =>
    this.options.credentials === undefined ? readBohriumCredentials() : this.options.credentials()

  constructor(options: BohriumHostAdapterOptions = {}) {
    super()
    this.options = options
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: BOHRIUM_PROVIDER_ID, name: BOHRIUM_PROVIDER_NAME }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const credential = await this.onCredential()
    if (credential === undefined) return []
    await this.refresh(credential)
    return this.models.map(model => this.describe(model))
  }

  override async resolveModel(_provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const known = this.models.find(row => row.id === model)
    if (known !== undefined) return this.describe(known)
    // The live catalogue may not have been read yet (a direct call before the
    // picker listed it). Read it once rather than describing an unknown shape.
    const credential = await this.onCredential()
    if (credential !== undefined) await this.refresh(credential)
    const fresh = this.models.find(row => row.id === model)
    if (fresh !== undefined) return this.describe(fresh)
    return this.describe({
      id: model, name: model, contextWindow: BOHRIUM_DEFAULT_CONTEXT, input: ['text'], optionId: model, sortOrder: 1000,
    })
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model, signal)
    return { model: resolved, stream: (streamOptions: GenerateOptions) => this.stream(streamOptions) }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const credential = await this.onCredential()
    if (credential === undefined || credential.accessKey === '') {
      throw new LlmError('还没有配置玻尔的 AccessKey。请在「玻尔·科学空间」渠道卡片里粘贴一个。', 'auth')
    }
    const modelId = typeof options['model'] === 'string' ? options['model'] : ''
    if (modelId === '') throw new LlmError('这条请求没有指定模型', 'invalid')
    const signal = options.signal instanceof AbortSignal ? options.signal : new AbortController().signal

    if (this.models.length === 0) await this.refresh(credential)
    const model = this.models.find(row => row.id === modelId)
    if (model === undefined) {
      throw new LlmError(`玻尔的这个 AccessKey 没有提供模型 ${modelId}`, 'invalid')
    }

    /** One ledger entry per physical call, filed under the `bohrium` channel. */
    const turnId = randomUUID()
    let usageTotal: TokenUsage | undefined
    let ok = false
    try {
      for await (const chunk of this.turn(options, credential, model, signal)) {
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
        ...(credential.userId === undefined ? {} : { account: credential.userId }),
        turnId,
        at: Date.now(),
        ok,
        ...(usageTotal === undefined ? {} : { usage: usageTotal }),
      })
    }
  }

  /** One turn, answered through the official OpenAPI. */
  private async *turn(
    options: GenerateOptions,
    credential: BohriumCredential,
    model: BohriumModel,
    signal: AbortSignal,
  ): AsyncGenerator<StreamChunk> {
    const images: BohriumImageInput[] = []
    const refs = imageRefsOf(options.messages)
    if (refs.length > 0) {
      if (!model.input.includes('image')) {
        throw new LlmError(`${modelId(model)} 只接受文本，这条请求带了图片`, 'invalid')
      }
      const store = this.options.attachments?.()
      if (store === undefined) {
        throw new LlmError('这条请求带了图片，但当前环境没有附件服务，无法把图片送到玻尔。', 'invalid')
      }
      for (const ref of refs) {
        const stored = await store.readImage(ref)
        images.push({
          filename: imageFileName(stored.ref.mediaType, stored.ref.name, ref.attachmentId),
          data: stored.data,
          mediaType: stored.ref.mediaType,
        })
      }
    }

    let textIndex: number | undefined
    let reasoningIndex: number | undefined
    let nextIndex = 0
    let sawText = false
    let usageTotal: TokenUsage | undefined
    const run = this.options.stream ?? streamBohriumOpenApi
    try {
      for await (const event of run({
        accessKey: credential.accessKey,
        modelOptionId: model.optionId,
        text: flattenPrompt(options),
        signal,
        ...(images.length === 0 ? {} : { images }),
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
            reasoningTokens: 0,
          }
        }
      }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      const status = error instanceof BohriumOpenApiError ? error.status : undefined
      const message = error instanceof Error ? error.message : String(error)
      if (status === 401 || status === 403) {
        throw new LlmError(`玻尔的 AccessKey 不可用，请在渠道卡片里确认：${message}`, 'AUTH', status === undefined ? undefined : { status })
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
  private async refresh(credential: BohriumCredential): Promise<void> {
    const account = credential.accessKey
    if (this.modelsFor === account && this.models.length > 0 && Date.now() - this.modelsAt < CATALOG_TTL_MS) return
    const live = await bohriumOpenApiCatalog(account, new AbortController().signal)
    if (live.models.length > 0) {
      this.models = live.models
      this.modelsFor = account
      this.modelsAt = Date.now()
    }
  }

  /** Everything the picker shows for one model. */
  private describe(model: BohriumModel): LlmResolvedModelInfo {
    return {
      provider: BOHRIUM_PROVIDER_ID,
      id: model.id,
      name: bohriumModelDisplayName(model),
      ...(model.description === undefined ? {} : { description: model.description }),
      inputModalities: model.input.includes('image') ? ['text', 'image'] : ['text'],
      defaultMaxTokens: BOHRIUM_DEFAULT_MAX_OUTPUT,
      context: { contextWindow: model.contextWindow },
    }
  }
}

/** The model's display name for error text. */
function modelId(model: BohriumModel): string {
  return model.name
}
