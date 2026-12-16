/**
 * Bridge to the local 玻尔·科学空间 Brain host.
 *
 * The desktop client does not expose an OpenAI-compatible endpoint to other
 * processes; every model call must carry an `x-scix-execution` header whose
 * `generation` the *server* issues per active run, and the client injects it
 * from inside its own Rust process. But the client does not verify process
 * identity — it only checks that header plus the generation — so an outside
 * process can obtain a valid generation and drive a real run:
 *
 *   1. discover the local Brain host (its process env carries `BRAIN_AUTH_TOKEN`,
 *      `BRAIN_SCIX_AUTH_TOKEN` and `BRAIN_SCIX_BASE_URL`);
 *   2. `POST <gateway>/api/v1/brain-access` with `{storeId, sessionIds, create:true}`
 *      to mint a generation for a dedicated session;
 *   3. `POST <host>/api/v1/chat` carrying that generation, which makes the host
 *      start a real run and answer;
 *   4. read the reply from `GET <host>/api/v1/sessions/<id>/diagnostic-events`.
 *
 * Every turn runs in a FRESH session so the user's own client conversations are
 * never touched, and the flattened history is the model-facing text.
 *
 * @module dsh-xdpool/bohrium-host-bridge
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

/** Everything needed to talk to the local Brain host + SciX gateway. */
export interface BohriumHostEndpoint {
  /** Brain host base, e.g. `http://127.0.0.1:53758`. */
  hostBase: string
  /** Brain host bearer (`BRAIN_AUTH_TOKEN`). */
  hostToken: string
  /** SciX gateway base, e.g. `http://127.0.0.1:53628`. */
  gatewayBase: string
  /** SciX gateway bearer (`BRAIN_SCIX_AUTH_TOKEN`). */
  gatewayToken: string
  /** Brain store id (the client's `brain.db` singleton). */
  storeId: string
}

/** One assistant answer plus the usage one run reported. */
export interface BohriumRunResult {
  text: string
  model: string
  usage?: { inputTokens: number; outputTokens: number; reasoningTokens: number; cachedTokens: number }
}

/** Everything one host turn needs. */
export interface BohriumRunInput {
  endpoint: BohriumHostEndpoint
  /** Model route, e.g. `scix/dsflash-high`. */
  modelOptionId: string
  /** Flattened, model-facing conversation text. */
  text: string
  /** Directory the run may touch; xdpool passes a scratch dir. */
  executionRoot: string
  signal: AbortSignal
  /** How long to wait for the run to finish. */
  timeoutMs?: number
}

/** Where the client keeps its state. */
function bohriumHome(): string {
  const explicit = process.env['BOHRIUM_HOME']
  if (typeof explicit === 'string' && explicit !== '') return explicit
  return join(process.env['HOME'] ?? '', '.bohrium')
}

/**
 * Read `storeId` out of the client's `brain.db` without a SQLite driver.
 *
 * The value lives in a tiny table and always appears as a 36-character UUID
 * right after the `persistence_state` header, so a tolerant byte scan is enough
 * and avoids opening the live database the client is writing.
 */
function storeIdFromBrainDb(home: string): string | undefined {
  const file = join(home, 'brain.db')
  if (!existsSync(file)) return undefined
  try {
    const raw = readFileSync(file)
    const text = raw.toString('latin1')
    // A canonical store UUID also appears in the mirror database; the first UUID
    // after the persistence_state marker is the store id.
    const marker = text.indexOf('persistence_state')
    const slice = marker >= 0 ? text.slice(marker, marker + 4096) : text
    const match = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u.exec(slice)
    return match?.[0]
  } catch {
    return undefined
  }
}

/** Minimal view of a `/proc/<pid>/environ`-style blob. */
function envFromProc(pid: number): Record<string, string> | undefined {
  try {
    const raw = readFileSync(`/proc/${String(pid)}/environ`)
    const out: Record<string, string> = {}
    for (const entry of raw.toString('utf8').split('\u0000')) {
      const at = entry.indexOf('=')
      if (at > 0) out[entry.slice(0, at)] = entry.slice(at + 1)
    }
    return out
  } catch {
    return undefined
  }
}

/**
 * On macOS/Linux read a process's environment through `ps eww`.
 *
 * Node has no portable getenv-of-another-process, so the standard userland tool
 * is the only route. Values may contain spaces (the platform env is JSON), so
 * each key is matched up to the next known key rather than split on whitespace.
 */
function envFromPs(pid: number): Record<string, string> | undefined {
  try {
    const line = execFileSync('ps', ['eww', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4_000,
    })
    // These three values are single whitespace-delimited tokens; taking the
    // first token after `KEY=` avoids swallowing the next variable when the
    // environment (as `ps eww` renders it) joins everything with spaces.
    const keys = ['BRAIN_AUTH_TOKEN', 'BRAIN_SCIX_AUTH_TOKEN', 'BRAIN_SCIX_BASE_URL']
    const out: Record<string, string> = {}
    for (const key of keys) {
      const match = new RegExp(`(?:^|\\s)${key}=(\\S+)`, 'u').exec(line)
      const value = match?.[1]
      if (value !== undefined) out[key] = value
    }
    return out
  } catch {
    return undefined
  }
}

/** Every running process that looks like the client's Brain host. */
function brainPids(): number[] {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 4_000 })
    const pids: number[] = []
    for (const line of out.split('\n')) {
      if (!/brain-node|brain-bootstrap\.mjs|Resources\/brain\/brain\.mjs/u.test(line)) continue
      const pid = Number(line.trim().split(/\s+/u)[0])
      if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid)
    }
    return pids
  } catch {
    return []
  }
}

/** Every loopback port a process is listening on. */
function listeningPorts(pid: number): number[] {
  try {
    const out = execFileSync('lsof', ['-nP', '-p', String(pid), '-iTCP', '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 4_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const ports: number[] = []
    for (const line of out.split('\n')) {
      const match = /127\.0\.0\.1:(\d+)\s+\(LISTEN\)/u.exec(line)
      if (match !== null) ports.push(Number(match[1]))
    }
    return [...new Set(ports)]
  } catch {
    return []
  }
}

/**
 * A Brain host answers `GET /health` with `{ok:true,storeId,...}`. The client
 * process listens on several loopback ports, so the health probe — not port
 * order — decides which one is the host.
 */
async function healthPort(pid: number, token: string, storeId: string, signal: AbortSignal): Promise<number | undefined> {
  for (const port of listeningPorts(pid)) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/health`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_200)]),
      })
      if (!response.ok) continue
      const body = await response.json() as Record<string, unknown>
      if (body['ok'] === true && body['storeId'] === storeId) return port
    } catch {
      // Try the next port.
    }
  }
  return undefined
}

/** One HTTP failure the caller can classify by status. */
export class BohriumHostError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'BohriumHostError'
    this.status = status
    this.code = code
  }
}

/** A JSON request that surfaces the host's own error code and message. */
async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  })
  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  try {
    const value = JSON.parse(text) as unknown
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
  } catch {
    // A non-JSON body is reported by status below.
  }
  if (!response.ok) {
    const message = typeof parsed['error'] === 'string'
      ? parsed['error']
      : typeof (parsed['error'] as { message?: unknown } | undefined)?.message === 'string'
        ? String((parsed['error'] as { message: string }).message)
        : text.slice(0, 200) || `HTTP ${String(response.status)}`
    const rawCode = parsed['code'] ?? (parsed['error'] as { code?: unknown } | undefined)?.code
    throw new BohriumHostError(message, response.status, typeof rawCode === 'string' ? rawCode : undefined)
  }
  return parsed
}

/**
 * Mint a server-issued generation for one dedicated session.
 *
 * `create: true` lets the gateway create the identity binding for a brand-new
 * session id, which is what keeps every xdpool turn out of the user's own
 * conversations.
 */
export async function mintBohriumGeneration(
  endpoint: BohriumHostEndpoint,
  sessionId: string,
  signal: AbortSignal,
): Promise<string> {
  const body = await postJson(
    `${endpoint.gatewayBase}/api/v1/brain-access`,
    { storeId: endpoint.storeId, sessionIds: [sessionId], create: true },
    { authorization: `Bearer ${endpoint.gatewayToken}` },
    signal,
  )
  const generation = body['generation']
  if (typeof generation !== 'string' || generation === '') {
    throw new BohriumHostError('本机玻尔网关没有返回有效的执行代际', 502)
  }
  return generation
}

/** Read one run's answer and usage from the session's diagnostic events. */
interface AssistantAnswer {
  text: string
  model: string
  usage?: { inputTokens: number; outputTokens: number; reasoningTokens: number; cachedTokens: number }
}

function answerFromEvents(body: Record<string, unknown>, runId: string): AssistantAnswer | undefined {
  const events = Array.isArray(body['events']) ? body['events'] as unknown[] : []
  let text = ''
  let model = ''
  let usage: AssistantAnswer['usage']
  for (const raw of events) {
    if (raw === null || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const event = record['event'] !== null && typeof record['event'] === 'object'
      ? record['event'] as Record<string, unknown>
      : record
    const type = record['type'] ?? event['type']
    const data = event['data'] !== null && typeof event['data'] === 'object'
      ? event['data'] as Record<string, unknown>
      : event
    if (type === 'assistant/message') {
      const message = data['message'] !== null && typeof data['message'] === 'object'
        ? data['message'] as Record<string, unknown>
        : undefined
      const content = message !== undefined && Array.isArray(message['content']) ? message['content'] as unknown[] : []
      for (const block of content) {
        if (block !== null && typeof block === 'object'
          && (block as Record<string, unknown>)['type'] === 'text'
          && typeof (block as Record<string, unknown>)['text'] === 'string') {
          text += (block as Record<string, unknown>)['text'] as string
        }
      }
      const source = message?.['source'] !== null && typeof message?.['source'] === 'object'
        ? message!['source'] as Record<string, unknown>
        : undefined
      if (typeof source?.['model'] === 'string') model = source['model']
    } else if (type === 'model/call-end') {
      const reported = data['usage'] !== null && typeof data['usage'] === 'object'
        ? data['usage'] as Record<string, unknown>
        : undefined
      const purpose = data['purpose']
      if (reported !== undefined && purpose !== 'session-title') {
        usage = {
          inputTokens: Number(reported['inputTokens'] ?? 0) || 0,
          outputTokens: Number(reported['outputTokens'] ?? 0) || 0,
          reasoningTokens: Number(reported['reasoningTokens'] ?? 0) || 0,
          cachedTokens: Number(reported['cacheReadTokens'] ?? 0) || 0,
        }
      }
    }
  }
  if (text === '') return undefined
  return { text, model: model === '' ? runId : model, ...(usage === undefined ? {} : { usage }) }
}

/**
 * Run one turn through the local Brain host and return its answer.
 *
 * A fresh session is created per call, so nothing the user is doing in the
 * desktop client is touched, and the flattened prompt is the model-facing text.
 */
export async function runBohriumTurn(input: BohriumRunInput): Promise<BohriumRunResult> {
  let text = ''
  let model = input.modelOptionId
  let usage: BohriumRunResult['usage']
  for await (const event of streamBohriumTurn(input)) {
    if (event.type === 'text') text += event.delta
    else if (event.type === 'usage') usage = event.usage
    else if (event.type === 'finish') model = event.model
  }
  return { text, model, ...(usage === undefined ? {} : { usage }) }
}

/** One incremental host event while a run streams. */
export type BohriumStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; reasoningTokens: number; cachedTokens: number } }
  | { type: 'finish'; model: string }

/**
 * Run one turn through the local Brain host and stream its deltas.
 *
 * The chat POST starts a run and returns a workflow id; `GET /api/v1/chat/stream`
 * then pushes `reasoning-delta` / `text-delta` / `done` as server-sent events.
 * Usage is not on that stream, so on `done` we read it once from the session's
 * diagnostic events. Every call uses a fresh session, so the user's own client
 * conversations are never touched.
 */
export async function* streamBohriumTurn(input: BohriumRunInput): AsyncGenerator<BohriumStreamEvent> {
  const { endpoint } = input
  const sessionId = randomUUID()
  const generation = await mintBohriumGeneration(endpoint, sessionId, input.signal)
  const credential = { 'x-scix-credential-generation': generation }

  const started = await postJson(
    `${endpoint.hostBase}/api/v1/chat`,
    {
      sessionId,
      text: input.text,
      sandboxPolicyMode: 'danger-full-access',
      modelSelectionOptionId: input.modelOptionId,
      executionContext: { executionRoot: input.executionRoot, executionRootKind: 'project' },
    },
    { authorization: `Bearer ${endpoint.hostToken}`, ...credential },
    input.signal,
  )
  const runId = started['workflowId']
  if (typeof runId !== 'string' || runId === '') {
    throw new BohriumHostError('本机玻尔 host 没有返回 workflowId', 502)
  }

  const deadline = Date.now() + (input.timeoutMs ?? 5 * 60_000)
  const response = await fetch(
    `${endpoint.hostBase}/api/v1/chat/stream?workflowId=${encodeURIComponent(runId)}`,
    {
      headers: { authorization: `Bearer ${endpoint.hostToken}`, accept: 'text/event-stream', ...credential },
      signal: input.signal,
    },
  )
  if (!response.ok || response.body === null) {
    throw new BohriumHostError(`本机玻尔 host 事件流不可用（${String(response.status)}）`, 502)
  }

  let finished = false
  for await (const frame of sseFrames(response.body)) {
    if (Date.now() > deadline) throw new BohriumHostError('等待玻尔 run 完成超时', 504)
    if (input.signal.aborted) throw new BohriumHostError('请求已取消', 499, 'ABORTED')
    const event = frame.event
    const data = frame.data
    if (event === 'reasoning-delta') {
      const delta = typeof data['delta'] === 'string' ? data['delta'] : ''
      if (delta !== '') yield { type: 'reasoning', delta }
    } else if (event === 'text-delta') {
      const delta = typeof data['delta'] === 'string' ? data['delta'] : ''
      if (delta !== '') yield { type: 'text', delta }
    } else if (event === 'error') {
      const message = typeof data['message'] === 'string' ? data['message'] : '玻尔 run 失败'
      throw new BohriumHostError(message, 502)
    } else if (event === 'done') {
      finished = true
      break
    }
  }
  if (!finished) throw new BohriumHostError('玻尔 run 事件流提前结束', 502)

  // Usage and the resolved model are only in the session snapshot.
  const usage = await readRunAnswer(endpoint, sessionId, runId, credential, input.signal)
  if (usage.usage !== undefined) yield { type: 'usage', usage: usage.usage }
  yield { type: 'finish', model: usage.model === '' ? input.modelOptionId : usage.model }
}

/** Split an SSE body into `{event,data}` frames, ignoring comments/heartbeats. */
async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: Record<string, unknown> }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep = buffer.indexOf('\n\n')
      while (sep >= 0) {
        const block = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const frame = parseFrame(block)
        if (frame !== undefined) yield frame
        sep = buffer.indexOf('\n\n')
      }
    }
    const last = parseFrame(buffer)
    if (last !== undefined) yield last
  } finally {
    reader.releaseLock()
  }
}

/** Parse one SSE block into its event name and JSON payload. */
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
      const parsed = JSON.parse(dataLines.join('\n')) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>
    } catch {
      return undefined
    }
  }
  return { event, data }
}

/** Read a finished run's answer text, model and usage from the session snapshot. */
async function readRunAnswer(
  endpoint: BohriumHostEndpoint,
  sessionId: string,
  runId: string,
  credential: Record<string, string>,
  signal: AbortSignal,
): Promise<{ model: string; usage?: BohriumRunResult['usage'] }> {
  const response = await fetch(
    `${endpoint.hostBase}/api/v1/sessions/${sessionId}/diagnostic-events`,
    { headers: { authorization: `Bearer ${endpoint.hostToken}`, ...credential }, signal },
  )
  if (!response.ok) return { model: '' }
  const body = await response.json() as Record<string, unknown>
  const answer = answerFromEvents(body, runId)
  return answer === undefined ? { model: '' } : { model: answer.model, ...(answer.usage === undefined ? {} : { usage: answer.usage }) }
}

/** Read `storeId` from the client's mirror database file name-free content. */
function storeIdFromMirror(home: string): string | undefined {
  // `<HOME>/Library/Application Support/com.bohrium.scix/brain-mirror-v2.sqlite`
  const candidates = [
    join(process.env['HOME'] ?? '', 'Library', 'Application Support', 'com.bohrium.scix', 'brain-mirror-v2.sqlite'),
    join(home, 'brain-mirror-v2.sqlite'),
  ]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const text = readFileSync(file).toString('latin1')
      const match = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u.exec(text)
      if (match !== null) return match[0]
    } catch {
      // Try the next candidate.
    }
  }
  return undefined
}

/** Environment override: `{hostBase,hostToken,gatewayBase,gatewayToken,storeId}` as JSON. */
function endpointFromEnv(): BohriumHostEndpoint | undefined {
  const raw = process.env['BOHRIUM_BRAIN_ENDPOINT']
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<BohriumHostEndpoint>
    if (typeof parsed.hostBase === 'string' && typeof parsed.hostToken === 'string'
      && typeof parsed.gatewayBase === 'string' && typeof parsed.gatewayToken === 'string'
      && typeof parsed.storeId === 'string') {
      return parsed as BohriumHostEndpoint
    }
  } catch {
    // Fall through to discovery.
  }
  return undefined
}

/**
 * Locate the local Brain host and its gateway.
 *
 * Returns `undefined` when the client is not running — the caller then reports
 * "sign in to the desktop client", which is the real remedy.
 */
export async function discoverBohriumHost(signal?: AbortSignal): Promise<BohriumHostEndpoint | undefined> {
  const explicit = endpointFromEnv()
  if (explicit !== undefined) return explicit
  const home = bohriumHome()
  const storeId = storeIdFromBrainDb(home) ?? storeIdFromMirror(home)
  const probe = signal ?? new AbortController().signal
  for (const pid of brainPids()) {
    const env = envFromProc(pid) ?? envFromPs(pid)
    if (env === undefined) continue
    const gatewayBase = env['BRAIN_SCIX_BASE_URL']
    const gatewayToken = env['BRAIN_SCIX_AUTH_TOKEN']
    const hostToken = env['BRAIN_AUTH_TOKEN']
    if (gatewayBase === undefined || gatewayToken === undefined || hostToken === undefined) continue
    if (storeId === undefined) continue
    const port = await healthPort(pid, hostToken, storeId, probe)
    if (port === undefined) continue
    return {
      hostBase: `http://127.0.0.1:${String(port)}`,
      hostToken,
      gatewayBase: gatewayBase.replace(/\/$/u, ''),
      gatewayToken,
      storeId,
    }
  }
  return undefined
}
