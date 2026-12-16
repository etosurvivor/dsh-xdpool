/**
 * 玻尔·科学空间 upstream: catalogue, chat stream, and photon wallet.
 *
 * The chat endpoint is OpenAI-compatible (`stream: true`, SSE, `[DONE]`,
 * `reasoning_content` and `tool_calls`), so this module translates its frames
 * into a small event union and the host adapter maps those events onto the
 * harness stream protocol. The request's `Authorization` is always the session
 * read from the desktop client — no token is copied anywhere.
 *
 * @module dsh-xdpool/bohrium-upstream
 */
import { messageFromBody, failureMessage } from './error-body.ts'
import {
  BOHRIUM_CHAT_PATH,
  BOHRIUM_MEMBERSHIP_PATH,
  BOHRIUM_MODELS_PATH,
  BOHRIUM_QUOTA_PATH,
  BOHRIUM_WEB,
  normalizeBohriumModels,
  type BohriumModel,
} from './bohrium-protocol.ts'

/** What one catalogue read produced. */
export interface BohriumCatalog {
  models: readonly BohriumModel[]
  error?: string
  status?: number
}

/** The photon account summary the card's balance cell reads. */
export interface BohriumWallet {
  total?: number
  quotaTotal?: number
  quotaAvailable?: number
  extraTotal?: number
  photonNumber?: number
  level?: string
  expireDate?: string
  userType?: string
  error?: string
  status?: number
}

/** A failure the caller can classify by HTTP status. */
export class BohriumError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'BohriumError'
    this.status = status
    this.code = code
  }
}

/** One normalized chat frame. */
export type BohriumChatEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; index: number; id?: string; name?: string; argumentsDelta: string }
  | {
    type: 'usage'
    usage: { input: number; output: number; cached: number; reasoning: number; total?: number }
  }
  | { type: 'finish'; reason: string | undefined }

/** One message in the OpenAI wire shape. */
export interface BohriumMessage {
  role: string
  content?: string | Record<string, unknown>[] | null
  tool_call_id?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
}

/** A declared tool in the OpenAI function shape. */
export interface BohriumTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: 'application/json' }
}

function unwrap(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object') return {}
  const record = body as Record<string, unknown>
  const data = record['data']
  return data !== null && typeof data === 'object' ? data as Record<string, unknown> : record
}

function numberOf(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Read the catalogue. A 200 with no usable model is reported as an error by the caller. */
export async function bohriumCatalog(token: string, signal?: AbortSignal): Promise<BohriumCatalog> {
  try {
    const response = await fetch(`${BOHRIUM_WEB}${BOHRIUM_MODELS_PATH}`, {
      headers: bearer(token),
      signal: signal ?? AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return { models: [], status: response.status, error: failureMessage(response.status, text) }
    }
    const body = await response.json() as unknown
    return { models: normalizeBohriumModels(body) }
  } catch (error: unknown) {
    return { models: [], error: error instanceof Error ? error.message : String(error) }
  }
}

/** Read the photon balance and membership. */
export async function bohriumWallet(token: string, signal?: AbortSignal): Promise<BohriumWallet> {
  const headers = bearer(token)
  const timeout = signal ?? AbortSignal.timeout(15_000)
  try {
    const quotaResponse = await fetch(`${BOHRIUM_WEB}${BOHRIUM_QUOTA_PATH}`, { headers, signal: timeout })
    if (!quotaResponse.ok) {
      const text = await quotaResponse.text().catch(() => '')
      return { status: quotaResponse.status, error: failureMessage(quotaResponse.status, text) }
    }
    const quotaBody = await quotaResponse.json() as Record<string, unknown>
    const code = quotaBody['code']
    if (typeof code === 'number' && code !== 0) {
      return { error: messageFromBody(JSON.stringify(quotaBody)) || '读取光子余额失败' }
    }
    const quota = unwrap(quotaBody)
    let membership: Record<string, unknown> = {}
    try {
      const membershipResponse = await fetch(`${BOHRIUM_WEB}${BOHRIUM_MEMBERSHIP_PATH}`, { headers, signal: timeout })
      if (membershipResponse.ok) {
        const body = await membershipResponse.json() as Record<string, unknown>
        const membershipCode = body['code']
        if (typeof membershipCode !== 'number' || membershipCode === 0) membership = unwrap(body)
      }
    } catch {
      // Membership is presentation; the quota read alone is still a valid wallet.
    }
    const total = numberOf(quota, 'total')
    const quotaTotal = numberOf(quota, 'quotaTotal')
    const quotaAvailable = numberOf(quota, 'quotaAvailable')
    const extraTotal = numberOf(quota, 'extraTotal')
    const photonNumber = numberOf(membership, 'photonNumber')
    return {
      ...(total === undefined ? {} : { total }),
      ...(quotaTotal === undefined ? {} : { quotaTotal }),
      ...(quotaAvailable === undefined ? {} : { quotaAvailable }),
      ...(extraTotal === undefined ? {} : { extraTotal }),
      ...(photonNumber === undefined ? {} : { photonNumber }),
      ...(typeof membership['level'] === 'string' ? { level: membership['level'] } : {}),
      ...(typeof membership['expireDate'] === 'string' ? { expireDate: membership['expireDate'] } : {}),
      ...(typeof quota['userType'] === 'string' ? { userType: quota['userType'] } : {}),
    }
  } catch (error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** The readable message of one failed body. */
function failureOf(status: number, text: string): string {
  return failureMessage(status, text)
}

/** Whether a parsed SSE frame is an error envelope. */
function errorMessageOf(parsed: Record<string, unknown>): string | undefined {
  const error = parsed['error']
  if (typeof error === 'string' && error.trim() !== '') return error.trim()
  if (error !== null && typeof error === 'object') {
    const message = messageFromBody(JSON.stringify(parsed), 300)
    if (message !== '') return message
    return '上游返回错误'
  }
  return undefined
}

/**
 * Parse one SSE frame's payload lines into JSON objects.
 *
 * Comments (`: heartbeat`) and other fields are ignored, and a malformed JSON
 * line does not abort the stream: some gateways interleave keep-alive text.
 */
function framesOf(frame: string): { payloads: string[]; done: boolean } {
  const payloads: string[] = []
  let done = false
  for (const line of frame.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '') continue
    if (payload === '[DONE]') {
      done = true
      continue
    }
    payloads.push(payload)
  }
  return { payloads, done }
}

/** The next complete SSE frame in a buffer, if one is present. */
function nextFrame(buffer: string): { frame: string; rest: string } | undefined {
  const match = /\r?\n\r?\n/u.exec(buffer)
  if (match === null) return undefined
  return { frame: buffer.slice(0, match.index), rest: buffer.slice(match.index + match[0].length) }
}

/** Map one upstream `usage` object into our cumulative counts. */
function usageOf(usage: unknown): Extract<BohriumChatEvent, { type: 'usage' }>['usage'] | undefined {
  if (usage === null || typeof usage !== 'object') return undefined
  const record = usage as Record<string, unknown>
  const input = typeof record['prompt_tokens'] === 'number' ? record['prompt_tokens'] : undefined
  const output = typeof record['completion_tokens'] === 'number' ? record['completion_tokens'] : undefined
  if (input === undefined && output === undefined) return undefined
  const promptDetails = record['prompt_tokens_details']
  const completionDetails = record['completion_tokens_details']
  const cached = promptDetails !== null && typeof promptDetails === 'object'
    ? (promptDetails as Record<string, unknown>)['cached_tokens']
    : undefined
  const reasoning = completionDetails !== null && typeof completionDetails === 'object'
    ? (completionDetails as Record<string, unknown>)['reasoning_tokens']
    : undefined
  return {
    input: input ?? 0,
    output: output ?? 0,
    cached: typeof cached === 'number' && Number.isFinite(cached) ? cached : 0,
    reasoning: typeof reasoning === 'number' && Number.isFinite(reasoning) ? reasoning : 0,
    ...typeof record['total_tokens'] === 'number' ? { total: record['total_tokens'] } : {},
  }
}

/**
 * Run one streamed chat turn.
 *
 * `onDelta`-style queueing is deliberately absent: callers consume the async
 * generator and therefore see each SSE frame as it arrives.
 */
export async function* bohriumChatStream(input: {
  token: string
  model: string
  messages: readonly BohriumMessage[]
  system?: string
  tools?: readonly BohriumTool[]
  reasoningEffort?: string
  temperature?: number
  maxTokens?: number
  stop?: readonly string[]
  signal: AbortSignal
}): AsyncGenerator<BohriumChatEvent> {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (input.system !== undefined && input.system !== '') {
    body['messages'] = [{ role: 'system', content: input.system }, ...input.messages]
  }
  if (input.tools !== undefined && input.tools.length > 0) {
    body['tools'] = input.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
  }
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== '') {
    body['reasoning_effort'] = input.reasoningEffort
  }
  if (input.temperature !== undefined) body['temperature'] = input.temperature
  if (input.maxTokens !== undefined) body['max_tokens'] = input.maxTokens
  if (input.stop !== undefined && input.stop.length > 0) body['stop'] = input.stop

  const response = await fetch(`${BOHRIUM_WEB}${BOHRIUM_CHAT_PATH}`, {
    method: 'POST',
    headers: { ...bearer(input.token), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal: input.signal,
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new BohriumError(failureOf(response.status, text), response.status)
  }

  let finishReason: string | undefined
  let sawTools = false
  /**
   * Emit the events one parsed JSON payload carries.
   *
   * Usage may arrive on a chunk with an empty choices array, and the final
   * frame may be usage-only; both are handled here.
   */
  const emit = function* (parsed: Record<string, unknown>): Generator<BohriumChatEvent> {
    const errorMessage = errorMessageOf(parsed)
    if (errorMessage !== undefined) {
      const code = typeof parsed['code'] === 'number' ? parsed['code'] : 500
      throw new BohriumError(errorMessage, code)
    }
    const usage = usageOf(parsed['usage'])
    if (usage !== undefined) yield { type: 'usage', usage }
    const choices = parsed['choices']
    if (!Array.isArray(choices)) return
    for (const rawChoice of choices) {
      if (rawChoice === null || typeof rawChoice !== 'object') continue
      const choice = rawChoice as Record<string, unknown>
      if (typeof choice['finish_reason'] === 'string' && choice['finish_reason'] !== '') {
        finishReason = choice['finish_reason']
      }
      const rawDelta = choice['delta'] !== undefined && choice['delta'] !== null
        ? choice['delta']
        : choice['message']
      if (rawDelta === null || typeof rawDelta !== 'object') continue
      const delta = rawDelta as Record<string, unknown>
      if (typeof delta['content'] === 'string' && delta['content'] !== '') {
        yield { type: 'text', text: delta['content'] }
      }
      const reasoning = typeof delta['reasoning_content'] === 'string'
        ? delta['reasoning_content']
        : typeof delta['reasoning'] === 'string' ? delta['reasoning'] : ''
      if (reasoning !== '') yield { type: 'reasoning', text: reasoning }
      const calls = delta['tool_calls']
      if (!Array.isArray(calls)) continue
      for (const rawCall of calls) {
        if (rawCall === null || typeof rawCall !== 'object') continue
        const call = rawCall as Record<string, unknown>
        const fn = call['function'] !== null && typeof call['function'] === 'object'
          ? call['function'] as Record<string, unknown>
          : {}
        const id = typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : undefined
        const name = typeof fn['name'] === 'string' && fn['name'] !== '' ? fn['name'] : undefined
        const rawArguments = fn['arguments']
        const argumentsDelta = typeof rawArguments === 'string'
          ? rawArguments
          : rawArguments !== undefined && rawArguments !== null
            ? JSON.stringify(rawArguments)
            : ''
        const index = typeof call['index'] === 'number' && Number.isFinite(call['index'])
          ? call['index']
          : 0
        sawTools = true
        yield {
          type: 'tool-call',
          index,
          ...(id === undefined ? {} : { id }),
          ...(name === undefined ? {} : { name }),
          argumentsDelta,
        }
      }
    }
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json')) {
    const parsed = await response.json() as Record<string, unknown>
    yield* emit(parsed)
    yield { type: 'finish', reason: finishReason }
    return
  }
  if (response.body === null) throw new BohriumError('上游没有返回内容', 502)

  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  outer: for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true })
    for (;;) {
      const next = nextFrame(buffer)
      if (next === undefined) break
      buffer = next.rest
      const { payloads, done: frameDone } = framesOf(next.frame)
      for (const payload of payloads) {
        let parsed: Record<string, unknown>
        try {
          const value = JSON.parse(payload) as unknown
          if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
          parsed = value as Record<string, unknown>
        } catch {
          continue
        }
        yield* emit(parsed)
      }
      if (frameDone) {
        done = true
        break outer
      }
    }
  }
  // Some gateways close the body right after the last payload without a final
  // blank line. The remaining buffer is still a complete frame.
  if (!done) {
    const tail = framesOf(buffer)
    for (const payload of tail.payloads) {
      try {
        const value = JSON.parse(payload) as unknown
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          yield* emit(value as Record<string, unknown>)
        }
      } catch {
        // A truncated tail is not a claim about the answer; the finish below reports it.
      }
    }
  }
  yield { type: 'finish', reason: finishReason ?? (sawTools ? 'tool_calls' : undefined) }
}
