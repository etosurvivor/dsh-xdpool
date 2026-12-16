/**
 * 玻尔·科学空间 official OpenAPI client.
 *
 * The channel talks to `open.bohrium.com` with an AccessKey the user creates in
 * the portal. No desktop client needs to be running. DeepSeek is reached through
 * the platform's own `crayfish` agent, whose published model options are
 * `1` = deepseek-V4-pro and `2` = deepseek-V4-flash:
 *
 *   1. `GET /openapi/v4/shrimp/chat/entities/agent/crayfish/options` — the model
 *      options this account can select.
 *   2. `GET /openapi/v4/shrimp/context/models` — context windows per model id.
 *   3. `GET /openapi/v4/shrimp/models` — input modalities (image support).
 *   4. `POST /openapi/v4/shrimp/chat` — starts a run; `GET .../chat/stream`
 *      answers either with SSE frames directly (shrimp runtime) or a lobster
 *      `{streamUrl, streamCapability}` descriptor that is streamed from.
 *   5. `GET /openapi/v4/coding-plan/overview` — the photon balance.
 *
 * Images travel as session-workspace files: mint a scoped upload token, PUT the
 * bytes to the storage host, then name the file in the chat body's
 * `fileAttachments` / `artifactIds`.
 *
 * @module dsh-xdpool/bohrium-openapi
 */
import { failureMessage } from './error-body.ts'
import {
  BOHRIUM_DEEPSEEK_AGENT,
  BOHRIUM_OPENAPI_ORIGIN,
  BOHRIUM_DEFAULT_CONTEXT,
  type BohriumCredential,
  type BohriumModel,
} from './bohrium-protocol.ts'

/** One model option the agent publishes. */
export interface BohriumAgentOption {
  optionId: string
  displayName?: string | undefined
  description?: string | undefined
}

/** A failure the caller can classify. */
export class BohriumOpenApiError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'BohriumOpenApiError'
    this.status = status
    this.code = code
  }
}

/** The identity an AccessKey belongs to. */
export interface BohriumIdentity {
  id?: string | undefined
  username?: string | undefined
  displayName?: string | undefined
}

function bearer(accessKey: string): Record<string, string> {
  return { Authorization: `Bearer ${accessKey}`, Accept: 'application/json' }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringOf(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function numberOf(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Read a JSON response, raising the vendor's own message on failure. */
async function jsonRequest(url: string, init: RequestInit, signal: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, { ...init, signal })
  const text = await response.text().catch(() => '')
  let parsed: Record<string, unknown> = {}
  try {
    parsed = asRecord(JSON.parse(text) as unknown)
  } catch {
    // A non-JSON body is classified by status below.
  }
  if (!response.ok) {
    const message = typeof parsed['error'] === 'string'
      ? parsed['error']
      : failureMessage(response.status, text)
    const code = stringOf(parsed, 'code') ?? stringOf(asRecord(parsed['error']), 'code')
    throw new BohriumOpenApiError(message, response.status, code)
  }
  return parsed
}

/** The identity behind a key, for the account row. */
export async function bohriumIdentity(accessKey: string, signal: AbortSignal): Promise<BohriumIdentity> {
  const body = await jsonRequest(
    `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/shrimp/auth/me`,
    { headers: bearer(accessKey) },
    signal,
  )
  return {
    ...(stringOf(body, 'id') === undefined ? {} : { id: stringOf(body, 'id') }),
    ...(stringOf(body, 'username') === undefined ? {} : { username: stringOf(body, 'username') }),
    ...(stringOf(body, 'displayName') === undefined ? {} : { displayName: stringOf(body, 'displayName') }),
  }
}

/** One agent's published model options. */
export async function bohriumAgentOptions(
  accessKey: string,
  agentId: string,
  signal: AbortSignal,
): Promise<readonly BohriumAgentOption[]> {
  const body = await jsonRequest(
    `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/shrimp/chat/entities/agent/${encodeURIComponent(agentId)}/options`,
    { headers: bearer(accessKey) },
    signal,
  )
  const entity = asRecord(body['entity'])
  const rows = Array.isArray(entity['modelSelectionOptions']) ? entity['modelSelectionOptions'] as unknown[] : []
  const options: BohriumAgentOption[] = []
  for (const raw of rows) {
    const record = asRecord(raw)
    const optionId = stringOf(record, 'optionId')
    if (optionId === undefined) continue
    options.push({
      optionId,
      ...(stringOf(record, 'displayName') === undefined ? {} : { displayName: stringOf(record, 'displayName') }),
      ...(stringOf(record, 'description') === undefined ? {} : { description: stringOf(record, 'description') }),
    })
  }
  return options
}

/** Context windows, keyed by vendor model id. */
export async function bohriumContextWindows(
  accessKey: string,
  signal: AbortSignal,
): Promise<Map<string, number>> {
  const body = await jsonRequest(
    `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/shrimp/context/models`,
    { headers: bearer(accessKey) },
    signal,
  )
  const rows = Array.isArray(body['models']) ? body['models'] as unknown[] : []
  const out = new Map<string, number>()
  for (const raw of rows) {
    const record = asRecord(raw)
    const id = stringOf(record, 'id')
    const window = numberOf(record, 'contextWindow')
    if (id !== undefined && window !== undefined && window > 0) out.set(id, window)
  }
  return out
}

/** Image support, keyed by vendor model id. */
export async function bohriumImageSupport(
  accessKey: string,
  signal: AbortSignal,
): Promise<Map<string, boolean>> {
  const body = await jsonRequest(
    `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/shrimp/models`,
    { headers: bearer(accessKey) },
    signal,
  )
  const rows = Array.isArray(body['models']) ? body['models'] as unknown[] : []
  const out = new Map<string, boolean>()
  for (const raw of rows) {
    const record = asRecord(raw)
    const id = stringOf(record, 'id')
    if (id === undefined) continue
    const input = asRecord(record['imageInput'])
    out.set(id, input['supported'] === true)
  }
  return out
}

/**
 * The slug the picker uses for one option.
 *
 * `deepseek-V4-flash` → `deepseek-v4-flash`. The vendor's option id (`2`) is
 * carried separately because the chat body needs it and the slug would not do.
 */
export function bohriumModelSlug(option: BohriumAgentOption): string {
  const source = option.description ?? option.displayName ?? option.optionId
  return source.toLowerCase().replace(/[^a-z0-9.]+/gu, '-').replace(/^-+|-+$/gu, '') || option.optionId
}

/** The vendor's model id for an option, used to look up context and modalities. */
function vendorModelId(option: BohriumAgentOption): string | undefined {
  const source = option.description ?? option.displayName
  if (source === undefined) return undefined
  const lower = source.toLowerCase()
  // The agent options name the model family; the platform's own context table
  // keys the same models under `custom/<name>`.
  const known = ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4.1-flash']
  const hit = known.find(name => lower.includes(name))
  return hit === undefined ? undefined : `custom/${hit}`
}

/**
 * The DeepSeek models this key can use, with the vendor's own metadata.
 *
 * Context windows and image support come from the vendor's tables, never
 * invented: a model the tables do not name keeps the default window and is
 * reported text-only.
 */
export async function bohriumOpenApiCatalog(
  accessKey: string,
  signal: AbortSignal,
): Promise<{ models: readonly BohriumModel[]; error?: string; status?: number }> {
  try {
    const [options, windows, images] = await Promise.all([
      bohriumAgentOptions(accessKey, BOHRIUM_DEEPSEEK_AGENT, signal),
      bohriumContextWindows(accessKey, signal),
      bohriumImageSupport(accessKey, signal),
    ])
    const models: BohriumModel[] = []
    let sortOrder = 0
    for (const option of options) {
      const name = option.description ?? option.displayName ?? option.optionId
      const vendorId = vendorModelId(option)
      const contextWindow = (vendorId === undefined ? undefined : windows.get(vendorId)) ?? BOHRIUM_DEFAULT_CONTEXT
      const image = vendorId === undefined ? false : images.get(vendorId) === true
      models.push({
        id: bohriumModelSlug(option),
        name,
        ...(option.displayName === undefined || option.displayName === name
          ? {}
          : { description: option.displayName }),
        contextWindow,
        input: image ? ['text', 'image'] : ['text'],
        optionId: option.optionId,
        sortOrder: sortOrder++,
      })
    }
    return { models }
  } catch (error: unknown) {
    const status = error instanceof BohriumOpenApiError ? error.status : undefined
    return {
      models: [],
      error: error instanceof Error ? error.message : String(error),
      ...(status === undefined ? {} : { status }),
    }
  }
}

/** Photon balance through the OpenAPI, for the card's wallet cell. */
export async function bohriumOpenApiWallet(
  accessKey: string,
  signal: AbortSignal,
): Promise<{ total?: number; error?: string; status?: number }> {
  try {
    const body = await jsonRequest(
      `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/coding-plan/overview`,
      { headers: bearer(accessKey) },
      signal,
    )
    const data = asRecord(body['data'])
    const balances = asRecord(data['balances'])
    const photon = balances['photon']
    return typeof photon === 'number' && Number.isFinite(photon) ? { total: photon } : {}
  } catch (error: unknown) {
    const status = error instanceof BohriumOpenApiError ? error.status : undefined
    return {
      error: error instanceof Error ? error.message : String(error),
      ...(status === undefined ? {} : { status }),
    }
  }
}

/** One incremental event while an OpenAPI chat turn streams. */
export type BohriumOpenApiEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; cachedTokens: number } }
  | { type: 'finish'; text: string }

/** Split a body into SSE `{event,data}` blocks. */
async function* sseFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: Record<string, unknown> }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let separator = buffer.indexOf('\n\n')
      while (separator >= 0) {
        const frame = parseFrame(buffer.slice(0, separator))
        buffer = buffer.slice(separator + 2)
        if (frame !== undefined) yield frame
        separator = buffer.indexOf('\n\n')
      }
    }
    const last = parseFrame(buffer)
    if (last !== undefined) yield last
  } finally {
    reader.releaseLock()
  }
}

/** Parse one SSE block. */
function parseFrame(block: string): { event: string; data: Record<string, unknown> } | undefined {
  let event = ''
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
  }
  if (event === '' && dataLines.length === 0) return undefined
  let data: Record<string, unknown> = {}
  if (dataLines.length > 0) {
    try {
      data = asRecord(JSON.parse(dataLines.join('\n')) as unknown)
    } catch {
      return undefined
    }
  }
  return { event, data }
}

/** One image to attach to a run. */
export interface BohriumImageInput {
  /** The file name shown in the session workspace. */
  filename: string
  /** The image bytes. */
  data: Uint8Array
  /** The image's media type, e.g. `image/png`. */
  mediaType: string
}

/**
 * Upload one image into a fresh session workspace and return the attachment
 * descriptor the chat body names.
 *
 * The session id is chosen by the caller so the same value is used for the
 * upload token and the chat request; `upload/` is the workspace prefix the
 * platform reads attachments from.
 */
async function uploadImage(
  accessKey: string,
  sessionId: string,
  image: BohriumImageInput,
  signal: AbortSignal,
): Promise<{ id: string; path: string; filename: string }> {
  const tokenBody = await jsonRequest(
    `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/shrimp/workspace/sandbox-upload/token`,
    {
      method: 'POST',
      headers: { ...bearer(accessKey), 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: BOHRIUM_DEEPSEEK_AGENT, sessionId }),
    },
    signal,
  )
  const token = stringOf(tokenBody, 'token')
  const host = stringOf(tokenBody, 'host')
  const uploadPrefix = stringOf(tokenBody, 'uploadPrefix')
  if (token === undefined || host === undefined || uploadPrefix === undefined) {
    throw new BohriumOpenApiError('玻尔 OpenAPI 没有返回上传凭据', 502)
  }
  const objectPath = `${uploadPrefix}${image.filename}`
  const storageParam = Buffer.from(JSON.stringify({ path: objectPath }), 'utf8').toString('base64')
  const uploaded = await fetch(`${host}/api/upload/binary`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Storage-Param': storageParam,
      'Content-Type': image.mediaType,
    },
    body: image.data,
    signal,
  })
  if (!uploaded.ok) {
    throw new BohriumOpenApiError(failureMessage(uploaded.status, await uploaded.text().catch(() => '')), uploaded.status)
  }
  const relative = `upload/${image.filename}`
  return { id: `sandbox:${relative}`, path: relative, filename: image.filename }
}

/**
 * Read the first decoded chunk of a body, keeping the rest readable.
 *
 * The chat-stream endpoint's content type does not say which runtime answers:
 * lobster sends a JSON descriptor with an SSE content type. One peeked
 * character is enough to tell the two apart without buffering the stream.
 */
async function peek(body: ReadableStream<Uint8Array>): Promise<{ first: string; stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let first = ''
  while (first === '') {
    const { value, done } = await reader.read()
    if (done) break
    first = decoder.decode(value, { stream: true })
  }
  const rest = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        if (value.length > 0) {
          controller.enqueue(value)
          return
        }
      }
    },
    cancel() {
      void reader.cancel()
    },
  })
  return { first, stream: rest }
}

/** Put an already-read prefix back in front of a body. */
function prepend(stream: ReadableStream<Uint8Array>, prefix: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const reader = stream.getReader()
  let prefixSent = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!prefixSent) {
        prefixSent = true
        if (prefix !== '') controller.enqueue(encoder.encode(prefix))
        return
      }
      const { value, done } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      controller.enqueue(value)
    },
    cancel() {
      void reader.cancel()
    },
  })
}

/** Read a response body frame by frame, mapping the vendor's events. */
async function* consumeFrames(
  frames: AsyncGenerator<{ event: string; data: Record<string, unknown> }>,
): AsyncGenerator<BohriumOpenApiEvent> {
  let text = ''
  let usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | undefined
  for await (const frame of frames) {
    const { event, data } = frame
    if (event === 'text-delta') {
      const delta = stringOf(data, 'delta')
      if (delta !== undefined) {
        text += delta
        yield { type: 'text', delta }
      }
    } else if (event === 'reasoning-delta') {
      const delta = stringOf(data, 'delta')
      if (delta !== undefined) yield { type: 'reasoning', delta }
    } else if (event === 'span-end') {
      const input = numberOf(data, 'inputTokens')
      const output = numberOf(data, 'outputTokens')
      const cached = numberOf(data, 'cacheReadTokens')
      if (input !== undefined || output !== undefined) {
        usage = { inputTokens: input ?? 0, outputTokens: output ?? 0, cachedTokens: cached ?? 0 }
      }
    } else if (event === 'done') {
      if (usage !== undefined) yield { type: 'usage', usage }
      const answer = asRecord(data['textAnswer'])
      yield { type: 'finish', text: stringOf(answer, 'text') ?? text }
      return
    } else if (event === 'error') {
      const message = stringOf(data, 'message') ?? stringOf(data, 'error') ?? '玻尔 run 失败'
      throw new BohriumOpenApiError(message, 502)
    }
  }
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', text }
}

/**
 * Run one chat turn through the official OpenAPI and stream its deltas.
 *
 * A run with no images uses a fresh server-side session (`sessionId: "new"`).
 * A run with images mints its own session id first, uploads the files into that
 * session's workspace, and names them in `fileAttachments`.
 */
export async function* streamBohriumOpenApi(input: {
  accessKey: string
  /** The agent's option id, e.g. `2` for deepseek-V4-flash. */
  modelOptionId: string
  /** The model-facing prompt text. */
  text: string
  signal: AbortSignal
  /** Images to attach; empty or absent means a text-only turn. */
  images?: readonly BohriumImageInput[] | undefined
  /** Agent to run; defaults to the DeepSeek one. */
  agentId?: string
}): AsyncGenerator<BohriumOpenApiEvent> {
  const agentId = input.agentId ?? BOHRIUM_DEEPSEEK_AGENT
  const images = input.images ?? []
  const sessionId = images.length > 0 ? crypto.randomUUID() : 'new'
  const attachments = []
  for (const image of images) {
    const uploaded = await uploadImage(input.accessKey, sessionId, image, input.signal)
    attachments.push(uploaded)
  }
  const started = await jsonRequest(
    `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/shrimp/chat`,
    {
      method: 'POST',
      headers: { ...bearer(input.accessKey), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentTarget: 'active',
        deliveryMode: 'queue',
        modelSelectionOptionId: input.modelOptionId,
        sandboxMode: 'cloud',
        sessionId,
        target: { agentId, kind: 'agent' },
        text: input.text,
        ...(attachments.length === 0 ? {} : {
          fileAttachments: attachments.map(item => ({
            filename: item.filename,
            id: item.id,
            kind: 'sandbox',
            path: item.path,
          })),
          artifactIds: attachments.map(item => item.id),
        }),
      }),
    },
    input.signal,
  )
  const workflowId = stringOf(started, 'workflowId')
  if (workflowId === undefined) throw new BohriumOpenApiError('玻尔 OpenAPI 没有返回 workflowId', 502)

  const metaResponse = await fetch(
    `${BOHRIUM_OPENAPI_ORIGIN}/openapi/v4/shrimp/chat/stream?workflowId=${encodeURIComponent(workflowId)}`,
    { headers: { ...bearer(input.accessKey), Accept: 'text/event-stream' }, signal: input.signal },
  )
  if (!metaResponse.ok) {
    throw new BohriumOpenApiError(failureMessage(metaResponse.status, await metaResponse.text().catch(() => '')), metaResponse.status)
  }
  /**
   * Which runtime answers is decided by the BODY, not the content type.
   *
   * The lobster runtime serves its `{streamUrl, streamCapability}` descriptor
   * with `content-type: text/event-stream` — the header says SSE while the body
   * is one JSON object. Trusting the header read that object as an empty SSE
   * stream and returned an empty answer. The shrimp runtime answers with real
   * SSE frames. So peek at the first byte: `{` is the descriptor, anything else
   * is a frame stream.
   */
  const { first, stream } = await peek(metaResponse.body as ReadableStream<Uint8Array>)
  if (!first.trimStart().startsWith('{')) {
    yield* consumeFrames(sseFrames(prepend(stream, first)))
    return
  }
  const descriptor = await new Response(stream).text()
  const meta = asRecord(JSON.parse(first + descriptor) as unknown)
  const streamUrl = stringOf(meta, 'streamUrl')
  const capability = stringOf(meta, 'streamCapability')
  if (streamUrl === undefined) throw new BohriumOpenApiError('玻尔 OpenAPI 的事件流地址缺失', 502)
  const lobsterResponse = await fetch(streamUrl, {
    headers: { Authorization: `Bearer ${capability ?? ''}`, Accept: 'text/event-stream' },
    signal: input.signal,
  })
  if (!lobsterResponse.ok) {
    throw new BohriumOpenApiError(failureMessage(lobsterResponse.status, await lobsterResponse.text().catch(() => '')), lobsterResponse.status)
  }
  yield* consumeFrames(sseFrames(lobsterResponse.body as ReadableStream<Uint8Array>))
}

/** A credential plus the identity its key belongs to, for the account row. */
export async function bohriumVerifiedCredential(
  accessKey: string,
  signal: AbortSignal,
): Promise<{ credential: BohriumCredential; models: number }> {
  const [identity, catalog] = await Promise.all([
    bohriumIdentity(accessKey, signal),
    bohriumOpenApiCatalog(accessKey, signal),
  ])
  if (catalog.error !== undefined) throw new BohriumOpenApiError(catalog.error, catalog.status ?? 502)
  return {
    credential: {
      accessKey,
      ...(identity.displayName === undefined ? {} : { nickname: identity.displayName }),
      ...(identity.id === undefined ? {} : { userId: identity.id }),
    },
    models: catalog.models.length,
  }
}
