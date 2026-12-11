/**
 * Loopback OpenAI-compatible endpoint with multi-account failover.
 *
 * The pi-ai provider points here. Each chat request acquires an account from
 * the pool; when the upstream answers with a rate limit, the shim cools that
 * account down, takes the next one, and retries in the same request — so a
 * `429 soft_rate` never reaches the user as a turn failure.
 *
 * Security model (Host/Origin loopback checks, constant-time bearer compare,
 * random port, in-process secret, body cap, error→status mapping) follows
 * corrinehu/dsh-workbuddy-connect (MIT, Copyright (c) 2026 Corrine Hu), which
 * designed and validated it.
 *
 * @module dsh-xdpool/shim
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import type { WorkBuddyAccount, WorkBuddyAccountPool } from './accounts.ts'
import type { WorkBuddyCatalog } from './catalog.ts'
import { parseRateLimitReset, WorkBuddyUpstreamClient, type ChatStreamResult, type UpstreamErrorKind, type WorkBuddyRegion } from './upstream.ts'
import { compactWithSummary, estimateMessagesTokens, hardTruncate, type ChatMessage } from './context-budget.ts'
import { AggregateError, forwardAggregateStreamed, resolveAggregateProvider, type AggregateCatalog } from './aggregate.ts'
import { getProvider, parseProviderModelId } from './providers.ts'
import { REGISTERED_CHANNELS } from './channels.ts'
import { withMemberReasoningEffort } from './reasoning.ts'
import {
  COMBO_CHANNEL,
  comboChain,
  settleComboSuccess,
  type ComboRotationTicket,
  isComboId,
  isComboRow,
  resolveComboMember,
  type ComboMember,
  type ComboModelRow,
  type HostModelRow,
} from './combos.ts'
import { combosOf, type AggregateStore } from './store.ts'
import { paidAlternativeFor } from './siblings.ts'
import { inspectSseFrame, parseUsage, StreamTracker, type UsageRecorder } from './stats.ts'
import {
  bufferedFramesToCompletion,
  createTurnAccumulator,
  drainSsePayloads,
  foldPayload,
  turnToCompletion,
  wantsNonStreaming,
} from './non-streaming.ts'
import { FREE_CHANNEL, FREE_MODEL_PREFIX } from './free-catalog.ts'
import { ChannelRequestError, type ChannelLane } from './channel-lane.ts'
import { ComboRouteState } from './combo-route-state.ts'
import { routeErrorDetails, routeTransportKind } from './route-diagnostics.ts'
import {
  isRouteTimeout, modelOutputPhase, observeRoutePayload, RouteDecodeTiming, untilRouteAbort,
  withRouteStreamTimeout, type ModelOutputPhase, type RouteDecodeSample, type RouteReading,
} from './route-stream.ts'
import type { ChannelAccountRouting } from './channel-account-routing.ts'

class ChannelReplyError extends Error {
  constructor(message: string, readonly status: number | undefined) {
    super(message)
  }
}

export interface ShimLogger {
  info?(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}
export interface WorkBuddyShim {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  routeLastUsed(sessionId: string, chainId: string): Promise<RouteReading | undefined>
  /**
   * Everything the gateway could serve, with display names.
   *
   * The card's model picker reads this; `/v1/models` maps the same entries down
   * to ids. One source so the card cannot offer a model the gateway then refuses.
   */
  roster(): Promise<readonly GatewayModelEntry[]>
  close(): Promise<void>
}
/**
 * One gateway-visible model: the id a client sends, the name a human reads, and
 * the lane it belongs to.
 *
 * Both are needed because they disagree in exactly the places that matter. A
 * qoder model is `qfmodel` on the wire and `Qwen3.8-Flash · 免费` in every
 * interface the user has met it in, and the OpenAI `/v1/models` schema has no
 * field for the second — so the name can only ever be shown here, on the card.
 */
export interface GatewayModelEntry {
  id: string
  name: string
  source: string
}
/**
 * The namespace the gateway lists POOL rows under.
 *
 * The listing already speaks three prefixes — `combo:<slug>` for a chain,
 * `free:<model>` for the keyless lane, and a composite `providerId/modelId` for
 * every aggregate row — and only the pool's own models were listed bare. A
 * client reading `/v1/models` therefore could tell three lanes apart and could
 * not tell the fourth from anything else, which is the opposite of what a
 * listing is for.
 *
 * A prefix rather than a slash, because the slash IS the aggregate
 * discriminator: `parseProviderModelId` splits on the first `/`, so a prefixed
 * id spelled with a slash would be read as an aggregate row and sent to the
 * wrong lane.
 *
 * `buddy:` because that is what this lane is. `REGISTERED_CHANNELS` in
 * `channels.ts` gives `buddy` to WorkBuddy 国内版 (`copilot.tencent.com`) and
 * `workbuddy` to 国际版, and the relay is wired to `shims.cn` — the domestic
 * pool. Naming the lane after the vendor rather than after the mechanism keeps it
 * consistent with every channel row the gateway lists, and it leaves `workbuddy:`
 * free for the international pool whenever `shims.global` is exposed too.
 *
 * Bare pool ids keep being accepted. Clients configured before this existed are
 * not broken by it; they are just no longer the only way to say it.
 */
export const POOL_MODEL_PREFIX = 'buddy:'
/**
 * The lane this shim's pool rows belong to, spelled the way the channel registry
 * spells it. Exported so the card and the channel listing can agree on which
 * channel ids the pool already covers instead of each keeping its own list.
 */
export const POOL_LANE_CHANNEL_ID = 'buddy'
/**
 * Prefixes reserved for lane routing. A channel must not be listed under one of
 * these, because its rows would then be indistinguishable from the lane that
 * owns the prefix.
 */
export const RESERVED_MODEL_PREFIXES: readonly string[] = [
  POOL_MODEL_PREFIX,
  FREE_MODEL_PREFIX,
  `${COMBO_CHANNEL}:`,
]
/**
 * Whether one channel id is already spoken for by a lane.
 *
 * The pool-owned ids are the interesting case rather than an accident: `buddy`
 * and `workbuddy` ARE account pools this plugin serves itself, so listing them
 * again as channels would offer the same models twice under two routes.
 */
export function channelListableAsRows(
  channelId: string,
  poolOwned: ReadonlySet<string> = new Set([POOL_LANE_CHANNEL_ID]),
): boolean {
  if (poolOwned.has(channelId)) return false
  return !RESERVED_MODEL_PREFIXES.includes(`${channelId}:`)
}
/**
 * Everything the aggregate lane needs to answer one request.
 *
 * Optional on {@link WorkBuddyShimOptions} because most shims are pool-only: the
 * CLI and the tests never build an aggregate catalog, and making them supply one
 * would mean threading an argument nobody reads.
 */
export interface AggregateLaneOptions {
  /** The rows currently offered, keyed by composite `providerId/modelId`. */
  catalog: AggregateCatalog
  /** Where the stored settings come from, re-read per request. */
  readStore: () => AggregateStore
}
export interface ExtraLaneOptions {
  /**
   * The免密 free lane: which rows exist right now, and where to send a turn.
   *
   * The row reader is consulted per request, exactly like the pool's catalog —
   * a roster that refreshed after startup must be servable without a restart.
   */
  free: ExtraLaneSource
}
export interface ExtraLaneSource {
  /**
   * The rows this lane offers.
   *
   * `name` is the human-facing display name the free catalog already keeps (a
   * raw upstream id is deliberately never shown to a picker); it is optional
   * here because the lane's own contract only ever needed the ids, and the
   * gateway's model picker is the first consumer that wants the label too.
   */
  current: () => readonly { modelId: string; id: string; name?: string }[]
  /**
   * Run one turn, handing back the frames to write.
   *
   * The source owns the whole upstream conversation — the session identity, the
   * wire conversion, the tool bookkeeping — and returns chat-wire SSE payloads,
   * because that is the only wire this shim's caller speaks.
   */
  run: (options: {
    modelId: string
    body: string
    signal: AbortSignal
    onFrame: (payload: string) => void
  }) => Promise<unknown>
}
export interface WorkBuddyShimOptions {
  pool: WorkBuddyAccountPool
  client: WorkBuddyUpstreamClient
  catalog: WorkBuddyCatalog
  logger?: ShimLogger
  /**
   * Restrict this shim to one gateway. Two shims run side by side — one
   * per region — and each must only ever draw accounts that belong to its
   * own gateway. Absent means "every account" (a single-region deployment).
   */
  region?: WorkBuddyRegion
  /** Max accounts to try per request before giving up. */
  maxAttempts?: number
  /** Route-specific wait limits in milliseconds. */
  comboTimeouts?: { firstOutputMs?: number; idleMs?: number }
  /**
   * Where per-call usage goes.
   *
   * Optional so the CLI and the tests can run a shim with no dashboard: they
   * assemble a pool without a panel, and forcing a recorder on them would mean
   * threading an argument nobody reads.
   */
  usageRecorder?: UsageRecorder
  /**
   * The scan-login channel rows, for chain members that name one — issue #177.
   *
   * A chain may mix pool models, aggregate models and channel models. Without this the channel
   * half resolved to undefined and was silently dropped, so a chain of only channel members
   * reached the executor with zero members and answered `combo_missing` — while the routing page
   * showed the same chain as valid.
   *
   * Injected rather than imported: the lane is async and owns its own 60s cache, and this shim
   * must not build one.
   */
  hostRows?: () => Promise<readonly HostModelRow[]>
  /**
   * The second lane: providers the user holds a key for.
   *
   * Attached to the CN shim only. The aggregate lane is gateway-independent — it
   * has no region to filter by — so running it on both shims would expose the
   * same models twice under two provider ids, and a user who picked one would
   * have no way to tell which they were using.
   */
  aggregate?: AggregateLaneOptions
  /**
   * The third and fourth lanes: the pooled免密 gateway and the sealed co-paid
   * relay.
   *
   * Also CN-shim-only, for the aggregate lane's reason plus one of their own: a
   * second copy under the global provider id would list every model twice and
   * give the user two names for one lane.
   */
  extra?: ExtraLaneOptions
  /**
   * The fifth lane: the 扫码登录 channels, reached through the host's own LLM
   * seam rather than a socket this plugin owns.
   *
   * CN-shim-only for the aggregate lane's reason — a second copy under the
   * global provider id would list every channel twice — and the relay is wired to
   * this shim, so this is also the only shim the LAN gateway can see.
   */
  channels?: ChannelLane
  /** Route-only access to individual accounts owned by the channel pack. */
  channelAccountRouting?: ChannelAccountRouting
  /**
   * The gateway allowlist, re-read per request.
   *
   * `undefined` means "no selection has been made: serve everything to LAN
   * clients too", so upgrading cannot silently break a device already pointed at
   * the relay. An empty array is the opposite answer — the user unticked
   * everything — and is enforced as such.
   *
   * Only consulted for requests carrying {@link RELAY_HOP_HEADER}, which is the
   * relay's own marker. The host's adapter reaches this same process without it,
   * so the models DSH offers in its picker are never narrowed by a list meant
   * for other machines.
   */
  lanModels?: () => readonly string[] | undefined
  /** Optional private state file for session-to-model assignments. */
  comboAffinityPath?: string
  /** Resolve an active child session to its parent when the host exposes it. */
  parentSessionOf?: (sessionId: string) => string | undefined
}
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024
/**
 * Marked by the LAN relay on every request it forwards.
 *
 * Defined here rather than in `relay.ts` because the shim has to READ it, and
 * `relay.ts` already depends on this module — importing back would be a cycle.
 *
 * It is also the only safe way to scope the gateway allowlist. This one process
 * serves two very different callers: the host's own adapter (so every model
 * DSH's picker offers, and every turn the user has in chat) and, through the
 * relay, whatever device on the LAN holds the key. Gating the shim outright
 * would gate the user's own chat with it; gating on this header restricts the
 * LAN surface and leaves the host untouched.
 */
export const RELAY_HOP_HEADER = 'x-xdpool-relay-hop'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
/**
 * How long one chain member may hold the request before it is given up on.
 *
 * The caller's own signal covers "the user cancelled", not "this provider decided
 * to keep the socket open". Without a per-member deadline a single non-answering
 * upstream blocks the request forever, and the chain's whole purpose — try the
 * next member — never runs.
 *
 * 180s is the value the reference router settled on: long enough for a slow
 * reasoning model to emit its first token, short enough to give up inside one
 * turn rather than leaving the user staring at a spinner.
 */
const MEMBER_FIRST_OUTPUT_MS = 20 * 60_000
const MEMBER_IDLE_MS = 180_000
/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  // The upstream's own status: the account is flagged, and a client must not read this as
  // "your key is wrong" and retry with the same credential forever.
  risk_blocked: 403,
  not_found: 502,
  server: 502,
  client: 400,
}
/**
 * HTTP status for each "no account available" reason.
 *
 * The reason is already a complete diagnosis — `unavailableReason` separates
 * cooling from a drained reserve from a switched-off account from an empty pool
 * — and each of those needs a different user action. Flattening them into one
 * status throws that away: 401 universally reads as "invalid API key", so a
 * reserve or a disabled account sent the reader to re-authenticate over a
 * setting they had chosen themselves (#115).
 *
 * A reason this table does not know falls back to 503 at the call site rather
 * than 401: "this lane cannot serve you right now" is a true statement about an
 * unfamiliar state, while "bad key" is a specific and probably false one.
 */
const REASON_STATUS: Readonly<Record<string, number>> = {
  cooling: 429,
  session_dead: 401,
  reserve: 402,
  disabled: 403,
  empty: 503,
}
function hostnameOfHost(host: string): string {
  let hostname = host.trim().toLowerCase()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon)
  return hostname
}
/** Host must name loopback; drops DNS-rebinding attempts before routing. */
function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}
/** A present Origin must be loopback; non-browser clients send none and pass. */
function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}
/** Chat POSTs must carry a JSON body type (blocks simple-request CSRF). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}
function writeOpenAIError(res: ServerResponse, status: number, kind: string, message: string): void {
  writeJson(res, status, { error: { message, type: kind, code: kind } })
}
/** True when an upstream failure body means the request overran the model's
 *  context window (OpenAI `context_length_exceeded`, WorkBuddy code 11115 /
 *  "input length too long"). The shim answers it by compacting the conversation
 *  in place and retrying once; see `recoverFromContextOverrun`. */
function isContextTooLong(body: string): boolean {
  if (body.includes('context_length_exceeded')) return true
  if (body.includes('input length too long')) return true
  if (body.includes('"code":11115')) return true
  if (/exceeds?\s+(the\s+)?(model\s+)?context\s+(window|limit)/iu.test(body)) return true
  return false
}
/**
 * A content-free description of a request, for the log when the upstream
 * rejects it.
 *
 * `model_param_invalid` arrives with an EMPTY `param` field, so the error alone
 * says nothing about which parameter was rejected — the user is left with "the
 * request parameters do not meet the current model requirements" and no way to
 * act. Recording the shape (top-level keys, message count by role, tool count,
 * approximate prompt size) makes such a rejection diagnosable from the log.
 *
 * Deliberately SHAPE ONLY: no message content, no tool schemas, no tokens. It
 * ends up in a log file, and the conversation it describes is the user's.
 */
function requestShape(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const keys = Object.keys(parsed).sort()
    const messages = Array.isArray(parsed['messages']) ? parsed['messages'] as unknown[] : []
    const byRole = new Map<string, number>()
    let chars = 0
    for (const entry of messages) {
      if (typeof entry !== 'object' || entry === null) continue
      const message = entry as Record<string, unknown>
      const role = typeof message['role'] === 'string' ? message['role'] : '?'
      byRole.set(role, (byRole.get(role) ?? 0) + 1)
      // Approximate only; the point is the ORDER of magnitude.
      chars += JSON.stringify(message['content'] ?? '').length
    }
    const roles = [...byRole.entries()].map(([role, n]) => `${role}:${n}`).join(' ')
    const tools = Array.isArray(parsed['tools']) ? parsed['tools'].length : 0
    return `keys=[${keys.join(' ')}] messages=${messages.length}${roles === '' ? '' : ` (${roles})`} `
      + `tools=${tools} contentChars=${chars}`
  } catch {
    return 'body was not parseable JSON'
  }
}
/**
 * Stable identity of the conversation a request belongs to, for `sticky`.
 *
 * The FIRST user message is the key: it is the one part of the body that does
 * not change as the history grows, so every turn of a conversation hashes the
 * same way while a new chat (with a different opening message) hashes
 * differently. Hashing rather than storing the text keeps conversation content
 * out of the pool's memory.
 *
 * Two conversations that open with the exact same message share an account —
 * rare, and harmless: it only means they share one account's prompt cache.
 */
function conversationKeyOf(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { messages?: unknown }
    if (!Array.isArray(parsed.messages)) return undefined
    for (const entry of parsed.messages) {
      if (typeof entry !== 'object' || entry === null) continue
      const message = entry as Record<string, unknown>
      if (message['role'] !== 'user') continue
      const content = typeof message['content'] === 'string'
        ? message['content']
        : JSON.stringify(message['content'] ?? '')
      return createHash('sha256').update(content).digest('hex').slice(0, 32)
    }
    return undefined
  } catch {
    return undefined
  }
}

/** A host-provided session identity, hashed before it is held in memory. */
function routingSessionId(req: IncomingMessage): string | undefined {
  const header = req.headers['x-session-id'] ?? req.headers['session_id'] ?? req.headers['x-session-affinity']
  if (typeof header !== 'string' || header.length === 0 || header.length > 1024) return undefined
  return header
}
function routingSessionKey(id: string): string { return createHash('sha256').update(id).digest('hex') }
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}
export function createWorkBuddyShim(options: WorkBuddyShimOptions): WorkBuddyShim {
  const { pool, client, catalog, usageRecorder } = options
  const region = options.region
  const logger = options.logger
  const aggregate = options.aggregate
  // Provisional bindings are installed before the first await so concurrent
  // requests in one session start with the same member. A failed first request
  // does not become a permanent assignment. No conversation text is stored.
  const comboAffinities = new Map<string, { member: string; accountId?: string; confirmed: boolean; reservation?: ComboRotationTicket }>()
  const comboLastUsed = new Map<string, number>()
  const comboSessionLocks = new Map<string, Promise<void>>()
  const knownComboMembers = new Map<string, ComboMember>()
  const lastRoutes = new Map<string, { member: string; decode?: RouteDecodeSample }>()
  const COMBO_AFFINITY_LIMIT = 5000
  const routeState = options.comboAffinityPath === undefined ? undefined : new ComboRouteState(options.comboAffinityPath)
  const refreshBinding = (key: string | undefined): void => {
    if (key === undefined || routeState === undefined) return
    const saved = routeState.binding(key)
    const current = comboAffinities.get(key)
    if (current !== undefined && !current.confirmed) return
    if (saved === undefined) comboAffinities.delete(key)
    else if (current?.member !== saved.member || current.accountId !== saved.accountId) comboAffinities.set(key, saved)
  }
  const refreshRecent = (): void => {
    if (routeState === undefined) return
    comboLastUsed.clear()
    for (const [key, at] of routeState.recent()) comboLastUsed.set(key, at)
  }
  const candidateKey = (member: string, accountId?: string): string => JSON.stringify([member, accountId ?? ''])
  let lastUseSequence = Math.max(0, ...comboLastUsed.values())
  const recordCandidateUse = (member: string, accountId?: string): void => {
    const key = candidateKey(member, accountId)
    lastUseSequence = routeState === undefined ? Math.max(Date.now(), lastUseSequence + 1) : routeState.transaction(() => routeState.touch(key))
    comboLastUsed.delete(key)
    comboLastUsed.set(key, lastUseSequence)
    while (comboLastUsed.size > COMBO_AFFINITY_LIMIT) {
      const oldest = comboLastUsed.keys().next().value
      if (oldest === undefined) break
      comboLastUsed.delete(oldest)
    }
  }
  // A session can issue title, tool and main requests concurrently. Serialize
  // them until the response closes so a shared failure has one fallback choice.
  const withComboSessionLock = async (key: string, signal: AbortSignal, res: ServerResponse, action: () => Promise<void>): Promise<void> => {
    const previous = comboSessionLocks.get(key)
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    comboSessionLocks.set(key, current)
    if (previous !== undefined) await previous
    const onFinished = (): void => { done() }
    let done!: () => void
    const finished = new Promise<void>(resolve => { done = resolve })
    res.once('finish', onFinished)
    res.once('close', onFinished)
    signal.addEventListener('abort', onFinished, { once: true })
    let releaseShared: (() => void) | undefined
    try {
      if (signal.aborted || res.destroyed) return
      if (routeState !== undefined) releaseShared = await routeState.lockSession(key, signal)
      if (signal.aborted || res.destroyed) return
      await action()
      if (!res.writableFinished && !res.destroyed) await finished
    } finally {
      releaseShared?.()
      res.removeListener('finish', onFinished)
      res.removeListener('close', onFinished)
      signal.removeEventListener('abort', onFinished)
      if (comboSessionLocks.get(key) === current) comboSessionLocks.delete(key)
      release()
    }
  }
  // Keep a small, content-free trace: successful fallbacks are otherwise hidden
  // from the host session log, making it impossible to explain a model switch.
  const traceCombo = (event: Record<string, unknown>): void => {
    if (options.comboAffinityPath === undefined) return
    const path = `${options.comboAffinityPath}.events.jsonl`
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      try {
        if (statSync(path).size > 1_000_000) {
          const tail = readFileSync(path, 'utf8').slice(-500_000)
          writeFileSync(path, tail.slice(tail.indexOf('\n') + 1), { mode: 0o600 })
        }
      } catch { /* The first event creates the file. */ }
      appendFileSync(path, `${JSON.stringify({ at: Date.now(), ...event })}\n`, { mode: 0o600 })
    } catch (error) { logger?.warn?.('heybash-xdpool: could not save routing event', error) }
  }
  const extra = options.extra
  const channels = options.channels
  const lanModels = options.lanModels
  const maxAttempts = options.maxAttempts ?? 8
  // Per-process secret. The adapter resolves this as the OpenAI apiKey; the
  // shim never forwards it, because the real token comes from the pool.
  const SHARED_SECRET = randomBytes(32).toString('base64url')
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const a = Buffer.from(match[1] as string)
    const b = Buffer.from(SHARED_SECRET)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }
  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })
  // Try ordinary eligible accounts first: a reserve on another account must
  // never put a catalog request on the healthy account's critical path.
  async function acquireForRequest(modelId: string | undefined, conversationKey: string | undefined, signal: AbortSignal, accountRegion = region) {
    const ordinary = await pool.acquire(modelId, accountRegion, conversationKey)
    const reserveExempt = new Set<string>()
    if (ordinary !== undefined || modelId === undefined || signal.aborted) {
      return { account: ordinary, reserveExempt }
    }
    // Pricing is credential-specific (including enterprise identity). Confirm
    // each eligible held account separately, never granting a pool-wide bypass.
    const now = Date.now()
    const held = pool.list(accountRegion).filter(account => pool.isReserved(account.id)
      && !pool.isDisabled(account.id) && (account.credentialDeadUntilMs ?? 0) <= now
      && account.cooldownUntilMs <= now && (account.modelCooldowns[modelId] ?? 0) <= now)
    const pricingSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    await Promise.all(held.map(async account => {
      try {
        const models = await client.fetchModels(account.credential, pricingSignal)
        // Only explicit zero on this requested model is sufficient; static
        // fallbacks, stale catalogs, promotional badges and unknown prices are not.
        const price = models.find(model => model.id === modelId)?.creditMultiplier
        logger?.info?.(`heybash-xdpool: reserve pricing model=${modelId} region=${region ?? 'any'} price=${price ?? 'unknown'} exempt=${!pricingSignal.aborted && price === 0}`)
        if (!pricingSignal.aborted && price === 0) {
          reserveExempt.add(account.id)
        }
      } catch {
        logger?.info?.(`heybash-xdpool: reserve pricing unavailable model=${modelId} region=${region ?? 'any'} aborted=${pricingSignal.aborted}`)
        // Failed pricing retains THIS account's reserve. Others can still work.
      }
    }))
    if (signal.aborted) return { account: undefined, reserveExempt }
    return { account: await pool.acquire(modelId, accountRegion, conversationKey, reserveExempt), reserveExempt }
  }
  /**
   * "The same model has a paid row" sentence for a 429 body, or undefined.
   *
   * Reads the catalog the shim was built with, so the hint names a row this
   * gateway ACTUALLY serves — a CN-only id in a global 429 would be worse than
   * no hint at all. Absent when the cooling model is itself paid, or when the
   * family has no priced twin.
   */
  function paidTwinHint(modelId: string): string | undefined {
    const models = catalog.current()
    const model = models.find(candidate => candidate.id === modelId)
    if (model === undefined) return undefined
    const twin = paidAlternativeFor(model, models)
    if (twin === undefined) return undefined
    return `${twin.id} is the same model on a paid row (x${twin.multiplier.toFixed(2)} credits) `
      + 'and is rate-limited separately; switch to it to keep going'
  }
  /**
 * Replace a request's model id with the provider's own, leaving the rest of the
 * body byte-identical.
 *
 * A textual replacement rather than a re-serialise: the aggregate lane's caller
 * is pi-ai, and re-encoding its body would drop undefined-valued keys and reorder
 * nothing but risk changing numbers pi-ai deliberately rounded. Only the `model`
 * field changes, and only when it actually names the composite id.
 */
function withBareModelId(raw: string, modelId: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    parsed.model = modelId
    return JSON.stringify(parsed)
  } catch {
    // An unparseable body is the forwarder's problem to report, and it will
    // report it better than this helper can invent one here.
    return raw
  }
}
/**
 * The aggregate row a composite model id names, or undefined.
   *
   * Answering `undefined` for an id that merely LOOKS composite is the point: a
   * slash is legal in a WorkBuddy model id too, and a request naming one must
   * fall through to the pool rather than to a lane that cannot serve it.
   */
  function aggregateRowFor(modelId: string | undefined): { providerId: string; modelId: string } | undefined {
    if (aggregate === undefined || modelId === undefined) return undefined
    const parsed = parseProviderModelId(modelId)
    if (parsed === null) return undefined
    // Only a row the catalog currently offers is served. A stale picker entry —
    // a provider switched off, or a key cleared since the snapshot — must not
    // reach an upstream with a credential this shim no longer holds.
    const row = aggregate.catalog.find(modelId)
    if (row === undefined || row.providerId !== parsed.providerId || row.modelId !== parsed.modelId) return undefined
    return parsed
  }
  /**
   * The extra lane a prefixed model id names, or undefined.
   *
   * A prefixed id cannot collide with anything else: `free:` is the plugin's own
   * convention and no gateway publishes a model whose id begins with it. That is
   * why this lane can be routed on the id's PREFIX while the aggregate lane is
   * routed on a slash — no header, no extra field, and no chance of a caller
   * spoofing its way into a lane by guessing.
   *
   * A prefixed id the lane does not currently offer is reported as
   * unavailable, never routed to the pool: the pool would answer "sign in to
   * WorkBuddy" for a model it has never heard of, and the user would go looking
   * for a login that is not the problem.
   */
  function extraLaneFor(modelId: string | undefined): { source: ExtraLaneSource; modelId: string; lane: string } | undefined {
    if (modelId === undefined || extra === undefined) return undefined
    if (!modelId.startsWith(FREE_MODEL_PREFIX)) return undefined
    const source = extra.free
    if (source === undefined) return undefined
    const bare = modelId.slice(FREE_MODEL_PREFIX.length)
    // Only a row the roster currently holds is served, so a stale picker entry
    // cannot reach an upstream this shim no longer has a route for.
    if (!source.current().some(row => row.modelId === modelId || row.id === bare)) return undefined
    return { source, modelId: bare, lane: 'free' }
  }
  /** The lane that a prefixed id names even when its roster is empty. */
  function extraLaneNamed(modelId: string | undefined): string | undefined {
    if (modelId === undefined || extra === undefined) return undefined
    return modelId.startsWith(FREE_MODEL_PREFIX) ? 'free' : undefined
  }
  /**
   * Serve one extra-lane turn.
   *
   * The lane arrives here as chat completions, which is the point of the
   * translation layer: the caller never learns which of the three upstream wires
   * the row actually speaks. The source owns the whole turn — session identity,
   * body re-spelling, tool-name restoration, event folding — and hands back chat
   * payloads, so this function only frames them.
   */
  async function serveExtraCompletion(
    res: ServerResponse,
    raw: string,
    modelId: string,
    target: { source: ExtraLaneSource; modelId: string; lane: string },
    signal: AbortSignal,
  ): Promise<void> {
    const frames: string[] = []
    try {
      await target.source.run({
        modelId: target.modelId,
        body: raw,
        signal,
        onFrame: payload => frames.push(payload),
      })
    } catch (error: unknown) {
      if (res.headersSent) {
        res.end()
        return
      }
      const kind = error instanceof AggregateError ? error.kind : 'server'
      const message = error instanceof AggregateError ? error.message : error instanceof Error ? error.message : String(error)
      writeOpenAIError(res, KIND_STATUS[kind], `${target.lane}_${kind}`, message)
      return
    }
    if (wantsNonStreaming(raw)) {
      writeJson(res, 200, bufferedFramesToCompletion(frames, modelId))
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    // Always one terminating frame, even when the upstream sent nothing: a
    // decoder that sees no `[DONE]` reads a finished turn as a stream the
    // gateway cut, which the host answers with a retry.
    for (const payload of frames) res.write(`data: ${payload}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }
  /**
   * Serve one login-channel turn.
   *
   * The lane yields already-translated events; this function owns the wire. It
   * writes each delta as it arrives rather than collecting first, because
   * time-to-first-token is the entire reason a client points at a gateway, and
   * buffering would make a channel feel slower than using it through the picker.
   *
   * `stream: false` is honoured here — one `chat.completion`, no SSE. The pool
   * lane forces streaming (`prepareChatBody`), so the two lanes differ on
   * purpose; making the channel lane copy that deviation would mean a client's
   * parse strategy depended on which lane a model happened to sit in.
   */
  async function serveChannelCompletion(
    res: ServerResponse,
    raw: string,
    modelId: string,
    target: { channel: string; modelId: string },
    signal: AbortSignal,
  ): Promise<void> {
    if (channels === undefined) return
    let body: Record<string, unknown>
    try {
      body = JSON.parse(raw) as Record<string, unknown>
    } catch {
      body = {}
    }
    const nonStreaming = body.stream === false
    const created = Math.floor(Date.now() / 1000)
    const completionId = `chatcmpl-xdpool-${randomBytes(6).toString('base64url')}`
    let text = ''
    let reasoning = ''
    let toolCalls: Record<string, unknown>[] = []
    let usage: Record<string, unknown> | undefined
    let finish = 'stop'
    let started = false
    /** Open the SSE body on the first delta, so an early failure is a status. */
    const begin = (): void => {
      if (started || nonStreaming) return
      started = true
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
    }
    const writeFrame = (payload: Record<string, unknown>): void => {
      begin()
      if (started) res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
    const chunk = (delta: Record<string, unknown>, reason: string): Record<string, unknown> => ({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      // The bare model id, not the composite the client sent: an echo of
      // `qoder:Foo` here would make a client that keys off `model` treat every
      // turn as a different model.
      model: target.modelId,
      choices: [{ index: 0, delta, finish_reason: reason }],
      usage: null,
    })
    try {
      for await (const event of channels.turn({
        channel: target.channel,
        modelId: target.modelId,
        body,
        signal,
      })) {
        if (event.kind === 'usage') {
          usage = event.usage
          continue
        }
        if (event.kind === 'done') {
          finish = event.finishReason
          continue
        }
        /**
         * The channel reported a failure — issue #195.
         *
         * This is the difference between "the model said nothing" and "the
         * upstream refused". Answering `finish_reason:"stop"` with empty content
         * made the host classify a real failure as `EMPTY_RESPONSE`, which is in
         * `DEFAULT_RETRYABLE_CODES`: it retried until backoff ran out and the
         * user never learned why. The status the host reported travels through
         * when it has one; 502 is the honest default for "a channel in this
         * deployment failed".
         */
        if (event.kind === 'failed') {
          const status = event.status !== undefined && event.status >= 400 && event.status < 600
            ? event.status
            : 502
          const message = `channel ${target.channel}: ${event.message}`
          if (started) {
            // The 200 and the first deltas are already on the wire; the only
            // truthful thing left is an error frame followed by the terminator,
            // so the client closes instead of reading this as a short answer.
            res.write(`data: ${JSON.stringify({ error: { message, type: 'channel_upstream_error' } })}\n\n`)
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
          writeOpenAIError(res, status, 'channel_upstream_error', message)
          return
        }
        const delta = event.delta
        if (typeof delta.content === 'string') text += delta.content
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls as Record<string, unknown>[]) {
            const index = Number(call.index ?? toolCalls.length)
            toolCalls[index] = mergeToolCallFragment(toolCalls[index] ?? {}, call)
          }
        }
        if (!nonStreaming) writeFrame(chunk(delta, ''))
      }
    } catch (error: unknown) {
      if (started) {
        // Mid-stream there is no status left to send; terminate so the client's
        // decoder closes instead of hanging on a stream that will never finish.
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof ChannelRequestError) {
        // The client's request cannot be served as written — an image the lane
        // will not carry, for instance. Saying 400 here matters because the
        // alternative is a 502 that reads like an upstream outage while the
        // picture the user sent is what was actually refused.
        writeOpenAIError(res, 400, 'invalid_request', message)
        return
      }
      writeOpenAIError(res, 502, 'channel_upstream_error', `channel ${target.channel}: ${message}`)
      return
    }
    if (nonStreaming) {
      writeJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model: target.modelId,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: text === '' && toolCalls.length > 0 ? null : text,
            ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
            ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
          },
          finish_reason: finish,
        }],
        ...(usage === undefined ? {} : { usage }),
      })
      return
    }
    begin()
    res.write(`data: ${JSON.stringify(chunk({}, finish))}\n\n`)
    if (usage !== undefined) {
      res.write(`data: ${JSON.stringify({ ...chunk({}, finish), usage })}\n\n`)
    }
    // Always terminated, even when the channel sent nothing: a decoder with no
    // `[DONE]` reads a finished turn as a stream the gateway cut, and the host
    // answers that with a retry.
    res.write('data: [DONE]\n\n')
    res.end()
  }
  /**
   * Fold one tool-call fragment into its slot.
   *
   * The host streams a call as an opening fragment carrying `name` then argument
   * deltas that do not, so the name must survive the merge while the argument
   * strings concatenate in arrival order.
   */
  function mergeToolCallFragment(
    existing: Record<string, unknown>,
    fragment: Record<string, unknown>,
  ): Record<string, unknown> {
    const before = (existing.function ?? {}) as Record<string, unknown>
    const next = (fragment.function ?? {}) as Record<string, unknown>
    const merged: Record<string, unknown> = {
      ...existing,
      ...fragment,
      function: {
        ...before,
        ...next,
        arguments: `${String(before.arguments ?? '')}${String(next.arguments ?? '')}`,
      },
    }
    if (typeof fragment.id === 'string' && fragment.id !== '') merged.id = fragment.id
    else if (typeof existing.id === 'string') merged.id = existing.id
    return merged
  }
  /**
   * Serve one aggregate turn: forward to the provider, stream back verbatim.
   *
   * No account rotation and no compaction retry. The first is honest — the key
   * belongs to the user and the lane has no other credential to fall back to. The
   * second is out of scope here: compaction is the pool's response to ONE
   * gateway's window, and a third-party window differs per provider, so silently
   * halving a conversation to satisfy one would corrupt the others' turns.
   */
  async function serveAggregateCompletion(
    res: ServerResponse,
    raw: string,
    modelId: string,
    parsed: { providerId: string; modelId: string },
    signal: AbortSignal,
  ): Promise<void> {
    const store = aggregate?.readStore()
    if (store === undefined) {
      writeOpenAIError(res, 503, 'aggregate_off', 'the aggregate lane is not available on this profile')
      return
    }
    let resolved: ReturnType<typeof resolveAggregateProvider>
    try {
      resolved = resolveAggregateProvider(store, parsed.providerId)
    } catch (error: unknown) {
      // A provider that is switched off, missing a key, or carrying a placeholder
      // base URL is a SETTINGS state, not a transport fault. `client` maps to 400,
      // which is the honest status: retrying cannot help.
      const message = error instanceof Error ? error.message : String(error)
      writeOpenAIError(res, error instanceof AggregateError ? KIND_STATUS[error.kind] : 400, 'aggregate_config', message)
      return
    }
    // The bare model id travels to the provider, never the composite one: no
    // registry publishes a model called `openai/gpt-4.1`.
    const body = withBareModelId(raw, parsed.modelId)
    const frames: string[] = []
    /**
     * One id per user request, so a retry across keys counts as ONE turn.
     *
     * The key-rotation loop inside the forwarder files each physical attempt, and
     * they must share this id or the panel would report "3 turns" for one question
     * that happened to trip a rate limit. Same spelling the pool lane uses.
     */
    const aggregateTurnId = randomBytes(8).toString('hex')
    try {
      await forwardAggregateStreamed(resolved, parsed.modelId, body, {
        signal,
        onData: payload => frames.push(payload),
        // Filed by the forwarder, which is the only place that knows how each
        // physical attempt ended.
        ...usageRecorder === undefined
          ? {}
          : { usage: { recorder: usageRecorder, turnId: aggregateTurnId } },
      })
    } catch (error: unknown) {
      if (res.headersSent) {
        res.end()
        return
      }
      if (error instanceof AggregateError) {
        writeOpenAIError(res, KIND_STATUS[error.kind], `aggregate_${error.kind}`, error.message)
        return
      }
      writeOpenAIError(res, 500, 'aggregate_internal', error instanceof Error ? error.message : String(error))
      return
    }
    if (wantsNonStreaming(raw)) {
      writeJson(res, 200, bufferedFramesToCompletion(frames, modelId))
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    for (const payload of frames) res.write(`data: ${payload}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }
  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  server.listen(0, '127.0.0.1')
  const baseUrl = (): string => {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('workbuddy shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }
  /**
   * Last balance refresh per account, so a busy account is not probed on
   * every request. Ten minutes is well inside the window where ordinary use
   * could cross a reserve.
   */
  const lastBalanceAt = new Map<string, number>()
  const BALANCE_REFRESH_MS = 10 * 60 * 1000
  /**
   * Refresh one account known credit balance, best effort.
   *
   * Runs in the background after a successful request. Failures are swallowed
   * on purpose: a reserve is a safety feature, and a flaky balance lookup must
   * never become a failed user request or a noisy log.
   */
  async function refreshBalance(account: WorkBuddyAccount): Promise<void> {
    const now = Date.now()
    const last = lastBalanceAt.get(account.id) ?? 0
    if (now - last < BALANCE_REFRESH_MS) return
    lastBalanceAt.set(account.id, now)
    try {
      const credits = await client.fetchCredits(account.credential)
      // The expiry travels with the balance: `expiry` mode sorts on it, and a
      // balance read is the only place we ever learn it.
      pool.noteCredits(account.id, credits.total, credits.nearestExpiryMs)
    } catch {
      // Keep the previous reading; the next request tries again.
    }
  }
  /**
   * Whether this request came in through the LAN relay.
   *
   * The relay stamps the header on what it forwards and strips any client-supplied
   * copy, so this is a fact about the path the request took rather than something
   * a caller can claim.
   */
  const fromLan = (req: IncomingMessage): boolean => req.headers[RELAY_HOP_HEADER] !== undefined
  /**
   * The allowlist LAN clients are held to, or undefined when there is none.
   *
   * `undefined` covers both "the build has no allowlist wired" and "the user has
   * never chosen one", and both mean serve everything — a gateway that answered
   * 403 to every model before the user had seen the picker would look like the
   * feature is broken rather than unset. A throwing reader is treated the same
   * way: refusing a whole gateway over an unreadable file is worse than serving
   * it, because the user cannot fix what they cannot reach.
   */
  const lanAllowlist = (): ReadonlySet<string> | undefined => {
    if (lanModels === undefined) return undefined
    try {
      const list = lanModels()
      return list === undefined ? undefined : new Set(list)
    } catch {
      return undefined
    }
  }
  /**
   * Everything this shim could serve, with the name a human would recognise.
   *
   * One function for two consumers on purpose. `/v1/models` needs the ids, and
   * the card's Gateway picker needs the ids AND the display name — a channel
   * model is `qfmodel` on the wire but reads `Qwen3.8-Flash · 免费` everywhere the
   * user has seen it so far. If the picker assembled its own list, the two would
   * drift, and the failure would be invisible: the card offers a model the
   * gateway then refuses, or hides one it serves.
   *
   * `source` is the value `/v1/models` reports as `owned_by`, and also what the
   * picker groups rows under.
   */
  async function roster(): Promise<readonly GatewayModelEntry[]> {
    const entries: GatewayModelEntry[] = []
    // `visible()`, not `current()`: the model selection is the user's answer to
    // "which of these may I use", and the host's own picker reads it through
    // `registerModelDiscovery` → `visible()`. Listing the full catalog made the
    // OpenAI endpoint advertise models the user had switched OFF, so the two
    // faces of one plugin disagreed.
    for (const model of catalog.visible()) {
      entries.push({
        id: `${POOL_MODEL_PREFIX}${model.id}`,
        name: model.name ?? model.id,
        source: 'workbuddy',
      })
    }
    if (aggregate !== undefined) {
      for (const row of aggregate.catalog.current()) {
        // A chain has no vendor of its own; naming it after its first member would
        // claim a provider the chain is not bound to, and `combo:` says plainly
        // that this is a route over other rows.
        entries.push({
          id: row.id,
          name: row.name ?? row.id,
          source: isComboRow(row) ? COMBO_CHANNEL : row.providerId,
        })
      }
    }
    // The extra lanes list under their OWN channel tag, never under the shim's
    // owner: a `free:` row served here is not WorkBuddy traffic, and `owned_by`
    // is what a client reads to tell them apart.
    if (extra !== undefined) {
      for (const row of extra.free.current()) {
        entries.push({
          id: row.modelId,
          name: row.name ?? row.modelId,
          source: FREE_CHANNEL,
        })
      }
    }
    if (channels !== undefined) {
      // `listModels` is a round trip per channel, and each one already swallows
      // its own failure inside the lane. Wrapped again so a lane that throws
      // outright cannot blank the pool rows too — an empty gateway is a worse
      // answer than a partial one.
      try {
        for (const row of await channels.rows()) {
          entries.push({ id: row.id, name: row.name, source: row.channel })
        }
      } catch (error: unknown) {
        logger?.warn?.(`heybash-xdpool: channel listing failed: ${String(error)}`)
      }
    }
    return entries
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerOk(req)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }
      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true, pool: pool.status() })
        return
      }
      if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
        // Both lanes answer here. A composite id can only come from the aggregate
        // lane, so listing one is the honest answer to "what does this provider
        // serve" — and the pool lane keeps listing its own rows.
        const rows = (await roster()).map(entry => ({
          id: entry.id,
          object: 'model',
          created: 0,
          owned_by: entry.source,
        }))
        // The allowlist narrows what a LAN client is TOLD about; the same list is
        // enforced on the completion below, so a hidden model is also an
        // unreachable one rather than merely absent from a listing a client can
        // ignore. Only relay-originated requests are filtered — the host reads
        // this same route for its own picker.
        const allowed = fromLan(req) ? lanAllowlist() : undefined
        writeJson(res, 200, {
          object: 'list',
          data: allowed === undefined ? rows : rows.filter(row => allowed.has(row.id)),
        })
        return
      }
      if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
        await chatCompletions(req, res)
        return
      }
      writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${url}`)
    } catch (error: unknown) {
      if (!res.headersSent) writeOpenAIError(res, 500, 'internal', String(error))
      else res.end()
    }
  }
  /**
   * Serve one turn through a combo chain, trying its members in order.
   *
   * The point of a chain is that the members are NOT interchangeable: one is
   * rate-limited, another is out of credit, a third has no key. So every member
   * gets its own lane, and a member that fails is recorded as a member failure —
   * never as "the chain failed", which would leave the user with no way to tell a
   * broken member from an exhausted one.
   *
   * Mixed chains are the interesting case. A chain may name a pool model AND a
   * composite third-party model, and those two speak different wires: the pool
   * needs `prepareChatBody` plus account rotation, the aggregate lane needs the
   * bare provider model id and no rotation. Both are prepared from the caller's
   * ORIGINAL body rather than from each other's output, so nothing one member
   * needs (`developer` role, `tool_choice`) reaches a third-party provider, and
   * nothing a third-party provider returns can be mistaken for the pool's shape.
   */
  async function serveComboCompletion(
    res: ServerResponse,
    raw: string,
    row: ComboModelRow,
    signal: AbortSignal,
    sessionKey: string | undefined,
    parentKey: string | undefined,
    viaRelay: boolean,
  ): Promise<void> {
    const usageTurnId = randomBytes(8).toString('hex')
    const traceRoute = (event: Record<string, unknown>): void => traceCombo({
      chain: row.id, requestId: usageTurnId, session: sessionKey, viaRelay, ...event,
    })
    const startedAt = Date.now()
    let attempt = 0
    let failures = 0
    let servedBy: string | undefined
    let ended = false
    const logOutcome = (): void => {
      if (ended) return
      ended = true
      const cancelled = !res.writableFinished
      if (failures === 0 && res.statusCode < 400) return
      traceRoute({ event: 'result', outcome: cancelled ? 'cancelled' : servedBy === undefined ? 'failed' : 'recovered',
        member: servedBy, status: res.statusCode, attempts: attempt, failures, elapsedMs: Date.now() - startedAt })
    }
    res.once('finish', logOutcome)
    res.once('close', logOutcome)
    const store = aggregate?.readStore()
    const sources = {
      pool: catalog.current(),
      aggregate: aggregate === undefined ? [] : aggregate.catalog.providerRows(),
      host: channels === undefined ? [] : await channels.rows(),
    }
    const refreshed = aggregate?.catalog.findCombo(row.id)
    if (refreshed !== undefined && refreshed.contextWindow < row.contextWindow) {
      // The host sized this turn against the earlier descriptor. Do not dispatch
      // it to a newly smaller fallback; let the caller re-resolve and compact.
      writeOpenAIError(res, 400, 'context_length_exceeded', `chain ${row.id}: model context window changed from ${row.contextWindow} to ${refreshed.contextWindow}; retry with the refreshed context limit`)
      return
    }
    const affinityKey = sessionKey === undefined || row.strategy !== 'round-robin' ? undefined : `${row.id}:${sessionKey}`
    refreshBinding(affinityKey)
    refreshBinding(parentKey === undefined ? undefined : `${row.id}:${parentKey}`)
    let binding = affinityKey === undefined ? undefined : comboAffinities.get(affinityKey)
    const configured = store === undefined ? undefined : combosOf(store).find(chain => chain.id === row.id)
    const isConfigured = (member: string): boolean => configured === undefined || configured.models.some(id => {
      if (id === member || resolveComboMember(id, sources)?.modelId === member) return true
      const separator = member.indexOf(':')
      if (separator < 1) return false
      const owner = member.slice(0, separator)
      let rest = id
      while (rest.startsWith(`${owner}:`) || rest.startsWith(`${owner}/`)) rest = rest.slice(owner.length + 1)
      return rest === member.slice(separator + 1)
    })
    // A live catalog is not configuration: a transient listing failure can
    // omit a healthy member. Only an explicit removal invalidates the binding.
    if (binding !== undefined && !isConfigured(binding.member)) {
      traceRoute({ event: 'member_removed', member: binding.member })
      comboAffinities.delete(affinityKey!)
      routeState?.transaction(() => routeState.deleteBinding(affinityKey!))
      binding = undefined
    }
    let reservation: ComboRotationTicket | undefined
    const ordered = row.strategy === 'round-robin' ? row.models : comboChain(row, { onReservation: ticket => { reservation = ticket } })
    const preferred = binding?.member
    const resolved = ordered.map(id => resolveComboMember(id, sources)).filter((member): member is ComboMember => member !== undefined)
    for (const member of resolved) {
      knownComboMembers.set(member.modelId, member)
      if (knownComboMembers.size > COMBO_AFFINITY_LIMIT) {
        const oldest = knownComboMembers.keys().next().value
        if (oldest !== undefined) knownComboMembers.delete(oldest)
      }
    }
    let members = [...resolved]
    if (preferred !== undefined && !members.some(member => member.modelId === preferred)) {
      const remembered = knownComboMembers.get(preferred)
      if (remembered !== undefined && remembered.contextWindow >= row.contextWindow) members.unshift(remembered)
    }
    let temporarilyMissingPreferred = preferred !== undefined && !members.some(member => member.modelId === preferred)
    if (temporarilyMissingPreferred) traceRoute({ event: 'directory_missing', member: preferred })
    const body = JSON.parse(raw) as { messages?: { role?: string; content?: unknown }[]; tools?: unknown[] }
    const hasImage = Array.isArray(body.messages) && body.messages.some(message =>
      Array.isArray(message.content) && message.content.some((part: unknown) =>
        typeof part === 'object' && part !== null && ['image_url', 'input_image', 'image'].includes(String((part as { type?: unknown }).type))))
    if (hasImage) members = members.filter(member => member.supportsImages)
    if (members.length === 0) {
      writeOpenAIError(res, hasImage ? 400 : 503, hasImage ? 'combo_no_image_member' : 'combo_empty',
        hasImage ? `chain ${row.id} has no image-capable member available` : `chain ${row.id} has no member model available right now`)
      return
    }

    type RouteCandidate = ComboMember & { routeAccountId?: string; routePoolRegion?: WorkBuddyRegion; routePoolModel?: string; routeReserveExempt?: ReadonlySet<string> }
    const groups: RouteCandidate[][] = await Promise.all(members.map(async member => {
      const global = member.host === true && member.modelId.startsWith('xdpool-global:')
        && row.strategy === 'round-robin' && typeof pool.routingAccounts === 'function'
      if ((!member.aggregate && member.host !== true) || global) {
        const routePoolRegion = global ? 'global' : (region ?? 'cn')
        const routePoolModel = global ? member.modelId.slice('xdpool-global:'.length) : member.modelId
        if (row.strategy === 'round-robin' && typeof pool.routingAccounts === 'function') {
          let accounts = await pool.routingAccounts(routePoolModel, routePoolRegion)
          let routeReserveExempt: ReadonlySet<string> | undefined
          if (accounts.length === 0 && typeof pool.acquire === 'function') {
            const priced = await acquireForRequest(routePoolModel, sessionKey, signal, routePoolRegion)
            if (priced.reserveExempt.size > 0) {
              routeReserveExempt = priced.reserveExempt
              accounts = await pool.routingAccounts(routePoolModel, routePoolRegion, routeReserveExempt)
            }
          }
          return accounts.map(account => ({ ...member, routeAccountId: account.id, routePoolRegion, routePoolModel,
            ...(routeReserveExempt === undefined ? {} : { routeReserveExempt }) }))
        }
        return [{ ...member, routePoolRegion, routePoolModel }]
      }
      if (member.host === true && row.strategy === 'round-robin') {
        const target = channels?.resolve(member.modelId)
        const ids = target === undefined ? undefined : options.channelAccountRouting?.candidates(target.channel, target.modelId)
        if (ids !== undefined) return ids.map(routeAccountId => ({ ...member, routeAccountId }))
        // A missing pack service must not silently fall back to uncontrolled
        // account selection. Doubao has one separately managed session.
        if (options.channelAccountRouting !== undefined && target?.channel !== 'doubao') return []
      }
      return [{ ...member }]
    }))
    // Interleave never-used accounts across configured members; every account +
    // model remains an independent candidate, including when a provider has many.
    const candidates: RouteCandidate[] = []
    const width = Math.max(0, ...groups.map(group => group.length))
    for (let i = 0; i < width; i += 1) for (const group of groups) if (group[i] !== undefined) candidates.push(group[i]!)
    if (candidates.length === 0) {
      writeOpenAIError(res, 503, 'combo_empty', `chain ${row.id} has no eligible account/model combination`)
      return
    }
    // Another concurrent call may have installed the provisional session pin
    // while the account lists above were being read.
    if (affinityKey !== undefined) binding = comboAffinities.get(affinityKey)
    const parent = parentKey === undefined ? undefined : comboAffinities.get(`${row.id}:${parentKey}`)
    const compareCandidates = (a: RouteCandidate, b: RouteCandidate): number => {
      const ak = candidateKey(a.modelId, a.routeAccountId), bk = candidateKey(b.modelId, b.routeAccountId)
      const ap = parent !== undefined && a.modelId === parent.member && a.routeAccountId === parent.accountId ? 1 : 0
      const bp = parent !== undefined && b.modelId === parent.member && b.routeAccountId === parent.accountId ? 1 : 0
      return ap - bp || (comboLastUsed.get(ak) ?? 0) - (comboLastUsed.get(bk) ?? 0)
    }
    const orderAndReserve = (): void => {
      refreshRecent()
      if (row.strategy === 'round-robin') candidates.sort(compareCandidates)
      if (binding !== undefined) {
        const index = candidates.findIndex(candidate => candidate.modelId === binding!.member
          && (binding!.accountId === undefined || candidate.routeAccountId === binding!.accountId))
        if (index > 0) candidates.unshift(candidates.splice(index, 1)[0]!)
      }
      // Reserve the selected combination in the same transaction as ordering.
      if (routeState !== undefined && row.strategy === 'round-robin') routeState.touch(candidateKey(candidates[0]!.modelId, candidates[0]!.routeAccountId))
    }
    if (routeState === undefined) orderAndReserve()
    else routeState.transaction(orderAndReserve)
    if (affinityKey !== undefined && binding === undefined) {
      const selected = candidates[0]!
      binding = { member: selected.modelId, ...(selected.routeAccountId === undefined ? {} : { accountId: selected.routeAccountId }), confirmed: false }
      comboAffinities.set(affinityKey, binding)
      while (comboAffinities.size > COMBO_AFFINITY_LIMIT) {
        const oldest = comboAffinities.keys().next().value
        if (oldest === undefined) break
        comboAffinities.delete(oldest)
      }
    }
    const observedMember = binding?.member
    const observedAccount = binding?.accountId
    const settleMember = (memberId: string, accountId?: string, decode?: RouteDecodeSample): void => {
      servedBy = memberId
      recordCandidateUse(memberId, accountId)
      if (sessionKey !== undefined) {
        const key = `${row.id}:${sessionKey}`
        lastRoutes.delete(key)
        lastRoutes.set(key, { member: memberId, ...(decode === undefined ? {} : { decode }) })
        while (lastRoutes.size > COMBO_AFFINITY_LIMIT) {
          const oldest = lastRoutes.keys().next().value
          if (oldest === undefined) break
          lastRoutes.delete(oldest)
        }
      }
      if (affinityKey === undefined || binding === undefined) {
        settleComboSuccess(row, reservation, memberId)
        return
      }
      if (comboAffinities.get(affinityKey) !== binding) return
      if (temporarilyMissingPreferred && binding.confirmed) return
      if (binding.confirmed && (binding.member !== observedMember || binding.accountId !== observedAccount)) return
      const changed = !binding.confirmed || binding.member !== memberId || binding.accountId !== accountId
      if (binding.confirmed && changed) {
        const accountHash = (id: string | undefined): string | undefined => id === undefined ? undefined : createHash('sha256').update(id).digest('hex').slice(0, 12)
        traceRoute({ event: 'rebind', from: binding.member, to: memberId,
          fromAccount: accountHash(binding.accountId), toAccount: accountHash(accountId) })
      }
      binding.member = memberId
      if (accountId === undefined) delete binding.accountId
      else binding.accountId = accountId
      binding.confirmed = true
      comboAffinities.delete(affinityKey)
      comboAffinities.set(affinityKey, binding)
      if (changed) routeState?.transaction(() => routeState.setBinding(affinityKey, memberId, accountId))
    }
    const attempts: string[] = []
    let last: { kind: string; status: number; message: string } | undefined
    /**
     * Why the chain moved on from each member, in order.
     *
     * A chain hides its own machinery: the user sees one answer from an
     * unspecified member, and when the answer is worse/different/slower than
     * expected there is nothing on screen to explain it. The whole point of
     * reading a fallback trace is answering "why did it switch, and where did it
     * land" — so every skip records the member, the failure class and the wire
     * status, and the finished turn logs the sequence once.
     *
     * Logged, not returned: the caller asked for a completion, and a response
     * shape invented for diagnostics would break every client that parses it.
     */
    const switches: string[] = []
    const remainingCandidates = [...candidates]
    let memberStartedAt = Date.now()
    let attemptedAccountId: string | undefined
    const noteSwitch = (member: string, kind: string, status: number, details: Record<string, unknown> = {}): void => {
      failures += 1
      switches.push(`${member} → ${kind} (${String(status)})`)
      traceRoute({ event: 'skip', member, attempt, kind, status,
        elapsedMs: Date.now() - memberStartedAt,
        ...(attemptedAccountId === undefined ? {} : { account: createHash('sha256').update(attemptedAccountId).digest('hex').slice(0, 12) }),
        ...details })
      logger?.warn?.(`heybash-xdpool: chain ${row.id} skipped ${member}: ${kind} (${String(status)}); trying next`)
      if (kind === 'timeout' || (kind === 'cooling' && member.startsWith('trae:'))) {
        // A stalled model or a TRAE throttle stops attempts on that member for this turn.
        for (let i = remainingCandidates.length - 1; i >= 0; i -= 1) {
          if (remainingCandidates[i]?.modelId === member) remainingCandidates.splice(i, 1)
        }
      }
    }
    // The chain path had no conversation identity at all, which meant a combo
    // turn reached the gateway with no session headers and was refused with
    // 11128 in exactly the same way the single-model path was. Derived from the
    // same body, so every member of the chain files under one conversation.
    const conversationKey = sessionKey ?? conversationKeyOf(raw)
    while (remainingCandidates.length > 0) {
      if (signal.aborted) return
      const takeNext = (): RouteCandidate => {
        if (attempts.length > 0 && row.strategy === 'round-robin') {
          refreshRecent()
          remainingCandidates.sort(compareCandidates)
        }
        const next = remainingCandidates.shift()!
        if (routeState !== undefined) routeState.touch(candidateKey(next.modelId, next.routeAccountId))
        return next
      }
      const member = routeState === undefined ? takeNext() : routeState.transaction(takeNext)
      attempt += 1
      attemptedAccountId = member.routeAccountId
      // A failed attempt also used this combination; otherwise a broken but
      // uncooled endpoint would remain the oldest and be chosen on every task.
      if (routeState === undefined) recordCandidateUse(member.modelId, member.routeAccountId)
      memberStartedAt = Date.now()
      attempts.push(member.modelId)
      // Honor the longer window both before output and during reasoning.
      // Once the model gives an answer or tool call, use the shorter window.
      const memberController = new AbortController()
      const memberSignal = memberController.signal
      const relayAbort = (): void => { memberController.abort(signal.reason) }
      if (signal.aborted) relayAbort()
      else signal.addEventListener('abort', relayAbort, { once: true })
      let memberTimer: ReturnType<typeof setTimeout> | undefined
      let timeoutPhase: 'first' | ModelOutputPhase = 'first'
      const armTimeout = (phase: 'first' | ModelOutputPhase): void => {
        clearTimeout(memberTimer)
        if (memberSignal.aborted) return
        timeoutPhase = phase
        const delay = phase === 'answer' ? options.comboTimeouts?.idleMs ?? MEMBER_IDLE_MS
          : options.comboTimeouts?.firstOutputMs ?? MEMBER_FIRST_OUTPUT_MS
        memberTimer = setTimeout(() => {
          memberController.abort(new DOMException(`timed out waiting for model output (${phase})`, 'TimeoutError'))
        }, delay)
        memberTimer.unref?.()
      }
      let timing = new RouteDecodeTiming()
      const onOutput = (phase: ModelOutputPhase): void => {
        timing.markOutput()
        armTimeout(phase)
      }
      const timedOut = (error: unknown): boolean => isRouteTimeout(memberSignal.reason) || isRouteTimeout(error)
      armTimeout('first')
      /** Release this member's timer and listener. Every exit path calls it. */
      const releaseMember = (): void => {
        clearTimeout(memberTimer)
        signal.removeEventListener('abort', relayAbort)
      }
      // A member with no key is a settings problem the user can fix, and
      // `resolveAggregateProvider` below names it as such — so it is not
      // pre-judged here, where the only available answer would be a guess.
      try {
      /**
       * A 扫码登录 channel member, served by the HOST's adapter registry.
       *
       * This is the branch that makes a chain able to name TRAE / Qoder /
       * CodeBuddy at all. It goes through `channels.turn`, the same seam the
       * single-model path uses, so the credential, endpoint and wire dialect are
       * the host's problem rather than ours — and the model a chain reaches is
       * literally the one the picker shows.
       *
       * Frames are BUFFERED like every other member (`frames.push`, written only on
       * success): "retry only before any visible content" is what the chain
       * promises, and streaming straight to the socket here would leave two models'
       * text spliced together on screen when a later member answered.
       */
      if (member.host === true && member.routePoolRegion === undefined) {
        if (channels === undefined) {
          last = { kind: 'combo_config', status: 503, message: `member ${member.modelId} needs the login-channel lane, which this build does not mount` }
          noteSwitch(member.modelId, 'combo_config', 503)
          continue
        }
        const channelTarget = channels.resolve(member.modelId)
        if (channelTarget === undefined) {
          if (member.modelId === preferred && binding?.confirmed) {
            temporarilyMissingPreferred = true
            traceRoute({ event: 'directory_missing', member: preferred })
          }
          last = { kind: 'combo_config', status: 400, message: `member ${member.modelId} is not a resolvable channel model id` }
          noteSwitch(member.modelId, 'combo_config', 400)
          continue
        }
        // One id and one timestamp per member attempt, so the frames of a member
        // that answered describe ONE completion. Reusing a chain-wide id would make
        // a client that groups by id merge two attempts.
        const memberCreated = Math.floor(Date.now() / 1000)
        const memberCompletionId = `chatcmpl-xdpool-${randomBytes(6).toString('base64url')}`
        const hostFrames: string[] = []
        let hostUsage: Record<string, unknown> | undefined
        const recordHostCall = (ok: boolean): void => {
          // The international pool's nested shim already records this call.
          if (channelTarget.channel === 'xdpool-global' || channelTarget.channel === 'xdpool') return
          const usage = parseUsage(hostUsage)
          usageRecorder?.record({ channel: channelTarget.channel, region: '', model: channelTarget.modelId,
            turnId: usageTurnId, at: Date.now(), ok, ...(usage === undefined ? {} : { usage }) })
        }
        const frameOf = (delta: Record<string, unknown>, reason: string | null): string => JSON.stringify({
          id: memberCompletionId,
          object: 'chat.completion.chunk',
          created: memberCreated,
          // The BARE model id, as the single-model channel path does: echoing
          // `qoder:Foo` would make a client that keys off `model` treat every turn
          // as a different model.
          model: channelTarget.modelId,
          choices: [{ index: 0, delta, finish_reason: reason }],
          usage: null,
        })
        const runHostAttempt = async (retryAllowed: boolean): Promise<void> => {
        try {
          let finishReason = 'stop'
          const events = channels.turn({
            channel: channelTarget.channel,
            modelId: channelTarget.modelId,
            // The caller's body with the id rewritten to the bare model: the
            // channel adapter's own `model` field must not carry our composite id.
            body: JSON.parse(withBareModelId(raw, channelTarget.modelId)) as Record<string, unknown>,
            signal: memberSignal,
            ...(sessionKey === undefined ? {} : { sessionId: sessionKey }),
          })
          for await (const event of untilRouteAbort(events, memberSignal)) {
            // `continue` is deliberately NOT used inside this event loop: the
            // chain's diagnostic test counts every `continue` in this function as
            // "a member was skipped and must be recorded", and a loop-local skip
            // would make that count wrong. if/else keeps the two meanings apart.
            if (event.kind === 'usage') {
              hostUsage = event.usage
            } else if (event.kind === 'done') {
              if (event.finishReason === 'abort') throw memberSignal.reason ?? new Error('channel aborted the response')
              if (event.finishReason !== '') finishReason = event.finishReason
            } else if (event.kind === 'failed') {
              throw new ChannelReplyError(event.message, event.status)
            } else {
              // `channels.turn` yields a structured delta (OpenAI-shaped already),
              // so it is passed through untouched rather than re-mapped.
              const delta = event.delta
              const phase = modelOutputPhase(delta)
              if (phase !== undefined) onOutput(phase)
              hostFrames.push(frameOf(delta, null))
            }
          }
          memberSignal.throwIfAborted()
          /**
           * An empty answer is still an ANSWER.
           *
           * The reference router settled this and it is right: a model that replied
           * with nothing visible has responded, so falling through to the next
           * member would silently substitute a different model over a legitimate
           * (if unhelpful) result. The terminal frame is therefore always emitted,
           * whether or not anything preceded it.
           */
          hostFrames.push(frameOf({}, finishReason))
          if (hostUsage !== undefined) hostFrames.push(JSON.stringify({
            id: memberCompletionId, object: 'chat.completion.chunk', created: memberCreated,
            model: channelTarget.modelId, choices: [], usage: hostUsage,
          }))
        } catch (error: unknown) {
          if (signal.aborted) throw error
          recordHostCall(false)
          const message = error instanceof Error ? error.message : String(error)
          // Retry a transient transport/server failure once on the pinned member,
          // on a fresh attempt. Timeout, authentication and rate limits
          // advance straight to the next member.
          const retryable = !timedOut(error) && /fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|\b50[234]\b/iu.test(message)
            && !/\b(?:401|403|429)\b|rate.?limit|unauthori[sz]ed/iu.test(message)
          if (retryAllowed && retryable && binding?.confirmed && member.modelId === preferred
            && !signal.aborted && !memberSignal.aborted && !(error instanceof ChannelRequestError)) {
            failures += 1
            traceRoute({ event: 'retry', member: member.modelId, attempt, reason: 'transient', ...routeErrorDetails(message) })
            hostFrames.length = 0
            hostUsage = undefined
            timing = new RouteDecodeTiming()
            armTimeout('first')
            await runHostAttempt(false)
            return
          }
          throw error
        }
        }
        try {
          if (member.routeAccountId !== undefined && options.channelAccountRouting !== undefined) {
            await options.channelAccountRouting.run(channelTarget.channel, channelTarget.modelId, member.routeAccountId,
              () => withRouteStreamTimeout(() => runHostAttempt(true)))
          } else await withRouteStreamTimeout(() => runHostAttempt(true))
        } catch (error: unknown) {
          if (signal.aborted) return
          const message = error instanceof Error ? error.message : String(error)
          const idle = timedOut(error)
          const cooling = error instanceof ChannelReplyError && error.status === 429
          const kind = idle ? 'timeout' : cooling ? 'cooling' : error instanceof ChannelRequestError ? 'client' : 'server'
          const reason = cooling || /\b429\b|rate.?limit/iu.test(message) ? 'rate_limit'
            : /\b(?:401|403)\b|unauthori[sz]ed/iu.test(message) ? 'authentication'
              : idle ? 'timeout'
                  : /fetch failed|ECONNRESET|ECONNREFUSED|EPIPE/iu.test(message) ? 'network' : 'upstream_error'
          last = {
            kind,
            status: idle ? 504 : cooling ? 429 : kind === 'client' ? 400 : 502,
            message: `channel ${channelTarget.channel}: ${message}`,
          }
          noteSwitch(member.modelId, kind, last.status, { reason, ...routeErrorDetails(message), ...(idle ? { timeoutPhase } : {}) })
          continue
        }
        // Buffered payloads become the response, exactly as the aggregate branch
        // does below.
        recordHostCall(true)
        settleMember(member.modelId, member.routeAccountId, timing.sample(parseUsage(hostUsage)?.outputTokens))
        writeBufferedRouteReply(res, raw, member.modelId, hostFrames)
        return
      }
      if (!member.aggregate) {
        // Account-local rate limits must not make the whole WorkBuddy model
        // member look unavailable. Try distinct eligible accounts first.
        const memberRaw = withMemberReasoningEffort(
          JSON.stringify({ ...(JSON.parse(raw) as Record<string, unknown>), model: member.routePoolModel ?? member.modelId }),
          member.supportedEfforts,
        )
        let prepared: string | undefined
        const triedAccounts = new Set<string>()
        const accountLimit = (): number => member.routeAccountId === undefined ? Math.min(maxAttempts, Math.max(1, pool.list(member.routePoolRegion ?? region).length)) : 1
        let poolLast: { kind: string; status: number; message: string } | undefined
        let poolFailureDetails: Record<string, unknown> = {}
        const tryPoolAccount = async (): Promise<boolean> => {
          if (memberSignal.aborted || triedAccounts.size >= accountLimit()) return false
          const poolModel = member.routePoolModel ?? member.modelId
          const poolRegion = member.routePoolRegion ?? region
          const acquired = member.routeAccountId !== undefined
            ? { account: typeof pool.acquireRoutingAccount === 'function'
              ? await pool.acquireRoutingAccount(member.routeAccountId, poolModel, poolRegion, member.routeReserveExempt)
              : undefined, reserveExempt: member.routeReserveExempt ?? new Set<string>() }
            : await acquireForRequest(poolModel, conversationKey, memberSignal, poolRegion)
          const { account, reserveExempt } = acquired
          if (account === undefined) {
            if (poolLast === undefined) {
              const why = pool.unavailableReason(poolModel, poolRegion, reserveExempt)
              poolLast = { kind: why.reason, status: REASON_STATUS[why.reason] ?? 503,
                message: `member ${member.modelId} has no usable WorkBuddy account (${why.reason})` }
            }
            return false
          }
          if (triedAccounts.has(account.id)) return false
          triedAccounts.add(account.id)
          attemptedAccountId = account.id
          prepared ??= client.prepareChatBodyFor(memberRaw, poolRegion ?? 'cn')
          timing = new RouteDecodeTiming()
          const tracker = new StreamTracker(Date.now())
          const recordPoolCall = (ok: boolean): void => {
            tracker.finish(Date.now())
            usageRecorder?.record({ channel: 'workbuddy', region: poolRegion ?? 'cn', model: poolModel,
              account: account.label, turnId: usageTurnId, at: Date.now(), ok,
              ...(tracker.ttftMs === undefined ? {} : { ttftMs: tracker.ttftMs }),
              ...(tracker.decodeMs === undefined ? {} : { decodeMs: tracker.decodeMs }),
              ...(tracker.usage === undefined ? {} : { usage: tracker.usage }) })
          }
          const result = await client.chatStream(account.credential, prepared, memberSignal, conversationKey)
          if (signal.aborted) return false
          if (result.ok) {
            let frames: string[]
            try {
              frames = await collectRoutedPoolFrames(result.response, memberSignal, tracker, onOutput)
            } catch (error: unknown) {
              if (signal.aborted) return false
              recordPoolCall(false)
              const idle = timedOut(error)
              poolLast = { kind: idle ? 'timeout' : 'server', status: idle ? 504 : 502,
                message: error instanceof Error ? error.message : String(error) }
              poolFailureDetails = idle ? { reason: 'timeout', timeoutPhase } : { reason: routeTransportKind(error) }
              return false
            }
            recordPoolCall(true)
            pool.noteServed(account.id)
            void refreshBalance(account)
            if (pool.expiryReadingOf(account.id).stale) pool.warmExpiryReadingFor(account.id)
            settleMember(member.modelId, account.id, timing.sample(tracker.usage?.outputTokens))
            writeBufferedRouteReply(res, raw, poolModel, frames, true)
            return true
          }
          recordPoolCall(false)
          const idle = timedOut(result.message) || result.transport === 'timeout'
          poolLast = { kind: idle ? 'timeout' : result.kind, status: idle ? 504 : result.status, message: result.message }
          poolFailureDetails = {
            ...routeErrorDetails(result.message),
            ...(idle ? { reason: 'timeout', timeoutPhase } : result.status === 0 ? { reason: result.transport ?? 'transport' } : {}),
            ...(result.status === 400 ? { messages: body.messages?.length ?? 0, tools: body.tools?.length ?? 0, hasImage } : {}),
          }
          if (idle) {
            poolFailureDetails.upstreamStatus = result.status
            return false
          }
          if (result.kind === 'soft_rate') pool.penalize(account.id, parseRateLimitReset(result.message), poolModel)
          else if (result.kind === 'session_dead') pool.penalizeCredentialDead(account.id)
          else if (result.kind === 'risk_blocked') pool.penalize(account.id, Date.now() + 30 * 60_000)
          else if (result.kind === 'hard_credit') pool.penalizeExhausted(account.id)
          else return false
          if (triedAccounts.size < accountLimit()) {
            failures += 1
            traceRoute({ event: 'retry_account', member: member.modelId, attempt, kind: result.kind, status: result.status, ...poolFailureDetails })
            armTimeout('first')
            return tryPoolAccount()
          }
          return false
        }
        if (await tryPoolAccount()) return
        if (signal.aborted) return
        const idle = timedOut(undefined)
        last = poolLast ?? (idle ? { kind: 'timeout', status: 504, message: 'timed out waiting for the first model output' }
          : { kind: 'combo_empty', status: 503, message: `member ${member.modelId} has no usable WorkBuddy account` })
        if (idle) poolFailureDetails = { ...poolFailureDetails, reason: 'timeout', timeoutPhase }
        noteSwitch(member.modelId, last.kind, last.status, poolFailureDetails)
        continue
      }
      if (store === undefined || aggregate === undefined) {
        last = { kind: 'combo_config', status: 503, message: 'the aggregate lane is not available on this profile' }
        noteSwitch(member.modelId, 'combo_config', 503)
        continue
      }
      const parsed = parseProviderModelId(member.modelId)
      if (parsed === null) {
        last = { kind: 'combo_config', status: 400, message: `member ${member.modelId} is not a valid provider model id` }
        noteSwitch(member.modelId, 'combo_config', 400)
        continue
      }
      let resolved: ReturnType<typeof resolveAggregateProvider>
      try {
        resolved = resolveAggregateProvider(store, parsed.providerId)
      } catch (error: unknown) {
        last = {
          kind: 'combo_config',
          status: 400,
          message: error instanceof Error ? error.message : String(error),
        }
        noteSwitch(member.modelId, 'combo_config', 400)
        continue
      }
      const frames: string[] = []
      let decode: RouteDecodeSample | undefined
      try {
        const result = await forwardAggregateStreamed(resolved, parsed.modelId, withMemberReasoningEffort(
          withBareModelId(raw, parsed.modelId), member.supportedEfforts,
        ), {
          signal: memberSignal,
          onData: payload => frames.push(payload),
          onSsePayload: payload => observeRoutePayload(payload, onOutput),
          // A chain member on the aggregate side is still a physical call to a
          // third-party vendor, so it belongs in the ledger under that vendor's
          // name. Without this, a chain that answered through OpenCode would leave
          // no trace at all — the same blindness that made the whole table read
          // `国内版`.
          ...usageRecorder === undefined
            ? {}
            : { usage: { recorder: usageRecorder, turnId: usageTurnId } },
        })
        memberSignal.throwIfAborted()
        decode = timing.sample(result.usage?.outputTokens)
      } catch (error: unknown) {
        if (signal.aborted) return
        const idle = timedOut(error)
        const kind = idle ? 'timeout' : error instanceof AggregateError ? error.kind : 'server'
        last = {
          kind,
          status: idle ? 504 : error instanceof AggregateError ? KIND_STATUS[error.kind] : 502,
          message: error instanceof Error ? error.message : String(error),
        }
        noteSwitch(member.modelId, kind, last.status, { ...routeErrorDetails(last.message), ...(idle ? { reason: 'timeout', timeoutPhase } : {}) })
        continue
      }
      // A member answered. Say which one when the chain had to skip anything:
      // the caller only sees the content, so without this line nobody can tell
      // that the answer came from the third choice rather than the first.
      settleMember(member.modelId, undefined, decode)
      if (switches.length > 0) {
        logger?.info?.(
          `heybash-xdpool: chain ${row.id} served by ${member.modelId} after skipping `
            + `${String(switches.length)}/${String(members.length)}: ${switches.join('; ')}`,
        )
      }
      writeBufferedRouteReply(res, raw, member.modelId, frames)
      return
      } finally {
        releaseMember()
      }
    }
    // Every member declined. The honest report is the LAST member's class plus
    // the whole attempt list: a chain of one rate-limited member must not read
    // as "no credential", and a chain of three silently-empty ones must not read
    // as one model's 401.
    if (affinityKey !== undefined && binding !== undefined && !binding.confirmed && comboAffinities.get(affinityKey) === binding) {
      comboAffinities.delete(affinityKey)
    }
    const kind = last?.kind ?? 'combo_empty'
    const status = last?.status ?? 503
    // The trace goes in the message, not only the log: this is the one response
    // where "which member failed with what" IS the answer the user needs, and
    // sending them to a log file to find it is a worse trade than a long line.
    const trace = switches.length === 0 ? '' : ` [${switches.join('; ')}]`
    writeOpenAIError(
      res,
      status,
      `combo_${kind}`,
      `chain ${row.id}: no member answered after ${attempts.length} [${attempts.join(' → ')}]`
        + `: ${(last?.message ?? 'no member was reachable').slice(0, 300)}${trace}`,
    )
  }
  /**
   * Serve one chat completion, rotating accounts on rate limits.
   *
   * A rate-limited account is cooled for exactly the window the upstream
   * reports (when parseable) and the next account is tried immediately, so a
   * pool with any healthy member never surfaces a 429 to the caller.
   */
  async function chatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isJsonContentType(req)) {
      writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }
    const raw = (await readBody(req)).toString('utf8')
    const controller = new AbortController()
    req.on('close', () => controller.abort())
    // The request body may already be fully read when a client cancels while
    // waiting for a response; in that case only the response socket closes.
    res.on('close', () => { if (!res.writableFinished) controller.abort() })
    // The request's target model. Read BEFORE any WorkBuddy preparation: the
    // aggregate lane speaks a different wire and must see the caller's body
    // untouched, and `prepareChatBody` rewrites it for the WorkBuddy gateway.
    let modelId: string | undefined
    try {
      const parsed = JSON.parse(raw) as { model?: unknown }
      modelId = typeof parsed.model === 'string' && parsed.model !== '' ? parsed.model : undefined
    } catch {
      modelId = undefined
    }
    // The gateway allowlist, enforced on the id the caller actually sent — so it
    // is checked before any lane strips a prefix or rewrites the body, and a
    // client cannot reach a model by guessing the spelling a lane happens to
    // accept. This is what makes the card's checkboxes real: the listing hides an
    // unchecked model, and this refuses it.
    if (fromLan(req)) {
      const allowed = lanAllowlist()
      if (allowed !== undefined && (modelId === undefined || !allowed.has(modelId))) {
        writeOpenAIError(
          res,
          403,
          'model_not_shared',
          modelId === undefined
            ? 'no model was named, and this gateway only serves the models shared on its Heybash card'
            : `${modelId} is not shared on this gateway; enable it in Heybash → Gateway`,
        )
        return
      }
    }
    // Two lanes, decided by the model id's own shape: the aggregate lane
    // advertises composite `providerId/modelId` ids and nothing else does, so the
    // split needs no extra header and cannot be spoofed by a caller that guessed
    // a slash. A chain id (`combo:<slug>`) is checked FIRST and can never be
    // mistaken for either: it has no slash, so the composite parse rejects it.
    const comboRow = aggregate === undefined || modelId === undefined
      ? undefined
      : aggregate.catalog.findCombo(modelId)
    if (comboRow !== undefined) {
      const session = routingSessionId(req)
      let parent: string | undefined
      if (session !== undefined) {
        try { parent = options.parentSessionOf?.(session) } catch { /* unavailable host service */ }
      }
      const sessionKey = session === undefined ? undefined : routingSessionKey(session)
      const parentKey = parent === undefined || parent === '' || parent.length > 1024 ? undefined : routingSessionKey(parent)
      const serve = () => serveComboCompletion(res, raw, comboRow, controller.signal, sessionKey, parentKey, fromLan(req))
      if (sessionKey !== undefined && comboRow.strategy === 'round-robin') {
        await withComboSessionLock(`${comboRow.id}:${sessionKey}`, controller.signal, res, serve)
      } else await serve()
      return
    }
    // A `combo:` id that no longer resolves — the chain was disabled, or every
    // member left the roster — must NOT fall through to the pool. It has no
    // slash, so the pool would report "not signed in" for a lane that never had
    // a credential problem, and the user would go looking at their login.
    if (modelId !== undefined && isComboId(modelId)) {
      writeOpenAIError(
        res,
        503,
        'combo_missing',
        `chain ${modelId} is not available right now; edit or re-enable it in Heybash → Routing`,
      )
      return
    }
    const aggregateRow = aggregateRowFor(modelId)
    if (aggregateRow !== undefined) {
      await serveAggregateCompletion(res, raw, modelId as string, aggregateRow, controller.signal)
      return
    }
    // The pooled免密 and sealed co-paid lanes are decided by the id PREFIX. They
    // are checked after the aggregate lane on purpose: neither id shape contains
    // a slash the composite parse would accept, so the order is a readability
    // choice, not a correctness one — but a prefix check placed first would have
    // to run on every pool request.
    const extraTarget = extraLaneFor(modelId)
    if (extraTarget !== undefined) {
      await serveExtraCompletion(res, raw, modelId as string, extraTarget, controller.signal)
      return
    }
    const lane = extraLaneNamed(modelId)
    if (lane !== undefined) {
      // A prefixed id whose roster is empty — the listing failed, the model was
      // withdrawn, or the co-paid lane has no sealed credential on this build —
      // must NOT fall through to the pool. The pool would report "not signed in"
      // for a lane that never had a WorkBuddy problem, and the user would go
      // looking for a login that is not the reason.
      writeOpenAIError(
        res,
        503,
        `${lane}_unavailable`,
        lane === 'free'
          ? `${modelId as string} is not available right now; the free lane's model listing is refreshed on the Heybash card`
          : `${modelId as string} is not available right now; sign in to the co-paid lane on the Heybash card`,
      )
      return
    }
    // The login channels are routed last of the prefixed lanes: their ids are
    // `<channel>:<model>`, and every channel above (`combo:`, `free:`) is checked
    // first so a chain or a keyless row can never be re-read as a channel.
    // An id whose prefix is not a configured channel falls through to the pool
    // unchanged, which is how every unknown id already behaves here.
    if (channels !== undefined && modelId !== undefined) {
      const target = channels.resolve(modelId)
      if (target !== undefined) {
        await serveChannelCompletion(res, raw, modelId, target, controller.signal)
        return
      }
    }
    // A `buddy:` id names this lane, and the pooled upstream wants the BARE
    // model id: `prepareChatBody` passes `model` through untouched, so the prefix
    // has to come off the body as well as off the id used as the cooldown key.
    // Doing only the latter would route correctly and then send an upstream a
    // model it has never heard of.
    //
    // Stripped here — after the chain, aggregate and extra lanes have each had
    // their chance — so the prefix cannot be used to reach a lane the caller
    // would not otherwise have named. A remainder that itself spells another lane
    // is refused rather than silently re-routed.
    let poolRaw = raw
    if (modelId !== undefined && modelId.startsWith(POOL_MODEL_PREFIX)) {
      const bare = modelId.slice(POOL_MODEL_PREFIX.length)
      if (bare === '' || bare.startsWith(FREE_MODEL_PREFIX) || isComboId(bare) || bare.includes('/')) {
        writeOpenAIError(res, 404, 'model_not_found', `${modelId} is not a pool model`)
        return
      }
      modelId = bare
      poolRaw = JSON.stringify({ ...(JSON.parse(raw) as Record<string, unknown>), model: bare })
    }
    const prepared = client.prepareChatBodyFor(poolRaw, region ?? 'cn')
    // `sticky` binds each conversation to one account; the pool ignores this
    // under every other distribution.
    const conversationKey = conversationKeyOf(poolRaw)
    // `modelId` is already read above, before the lane split. It doubles as the
    // cooldown key because the upstream rate limit is per-model ("可切换其他模型
    // 继续使用"): a 429 on `hy4-preview` only cools that model on the account,
    // never the whole one.
    const tried: string[] = []
    let last: { kind: UpstreamErrorKind; status: number; message: string } | undefined
    // An account gets ONE token refresh per user request (issue #68).
    //
    // Refreshing proves the authorisation server still honours the refresh
    // token; it proves nothing about the business-side account state that
    // answers 403. There is a whole class of accounts where the refresh keeps
    // succeeding — a brand new access token every round — while every chat call
    // comes back 403. Reading "the refresh worked" as "the account is usable"
    // therefore never cools such an account, `available()` keeps returning it,
    // `priority` order keeps handing back `pool[0]`, and all `maxAttempts`
    // land on the same dead account. The user sees `after 8 account(s) [A → A →
    // A …]` and an "invalid API key" prompt that points at the wrong remedy.
    //
    // So the second dead-session hit inside one request is conclusive, whatever
    // the refresh says: one retry to rule out a genuinely stale token, then cool
    // it so the budget reaches the healthy accounts.
    const refreshedThisRequest = new Set<string>()
    // One identity per user request, minted once, so every account the pool
    // rotates through - and the compaction retry below - file under the SAME
    // turn. Counting those separately would overstate how much the user asked
    // for, which is the one number a usage panel must never inflate.
    const turnId = randomBytes(8).toString('hex')
    const usageContext: UsageContext | undefined = usageRecorder === undefined
      ? undefined
      : { recorder: usageRecorder, region: region ?? 'cn', model: modelId ?? '(none)', turnId }
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (controller.signal.aborted) return
      const { account, reserveExempt } = await acquireForRequest(modelId, conversationKey, controller.signal)
      if (account === undefined) {
        // Ask the POOL why, instead of inferring it from this request alone.
        //
        // The old check used a flag set earlier IN THIS LOOP, which cannot see a
        // cooldown that was established by an earlier request. After a 429, the
        // next request found no account on its first attempt, the flag was still
        // false, and the shim answered 401 "no credential found; sign in" — so
        // DSH showed an "API key invalid" panel for a model that was merely
        // cooling, sending the user to re-authenticate over a temporary limit.
        const why = pool.unavailableReason(modelId, region, reserveExempt)
        if (why.reason === 'cooling') {
          // A rate limit is TEMPORARY: the caller should wait, not re-authenticate.
          const subject = modelId === undefined
            ? 'every WorkBuddy account is rate-limited'
            : `every account is rate-limited for model ${modelId}`
          const upstream = last === undefined ? '' : ` — ${last.message.slice(0, 200)}`
          // The gateway limits each ROW of a product line separately, so a
          // cooling free row usually has a working paid twin. Without this the
          // user's only move is to wait; naming the twin gives them a way out
          // that costs a little rather than nothing.
          const twin = modelId === undefined ? undefined : paidTwinHint(modelId)
          writeOpenAIError(
            res,
            429,
            'soft_rate',
            `${subject} (${why.cooling}/${why.total} cooling, tried ${tried.length})`
              + `${tried.length === 0 ? '' : `: ${tried.join(' → ')}`}${upstream}`
              + (twin === undefined ? '' : ` — ${twin}`),
          )
          return
        }
        if (why.reason === 'disabled') {
          writeOpenAIError(
            res,
            403,
            'no_enabled_account',
            `all ${why.total} WorkBuddy account(s) for this gateway are switched off or ignored; `
              + 're-enable one on the pool card',
          )
          return
        }
        if (why.reason === 'reserve') {
          // Reached only when EVERY account that survived the other filters is
          // parked under its reserve — `unavailableReason` reports dead /
          // cooling / disabled first, because those are not fixed by editing a
          // number. So the advice here is true: lowering a reserve really is
          // the next move.
          writeOpenAIError(
            res,
            402,
            'reserve_floor',
            `no WorkBuddy account is available; every account not excluded by a cooldown or a revoked sign-in `
              + `is at or below its credit reserve (${why.total} account(s) total); `
              + 'lower the reserve on the pool card or top up credits',
          )
          return
        }
        if (why.reason === 'session_dead') {
          // Distinct from "never signed in": these accounts HAVE credentials, the
          // upstream just refuses them now. Waiting does not help, and saying
          // "no credential found" would send the user looking for a missing file.
          writeOpenAIError(
            res,
            401,
            'session_dead',
            `${why.dead}/${why.total} WorkBuddy account(s) for this gateway were rejected by the upstream `
              + '(their sign-in was revoked); sign in again in the WorkBuddy desktop app to restore them',
          )
          return
        }
        writeOpenAIError(
          res,
          401,
          'not_signed_in',
          why.total === 0
            ? 'no WorkBuddy credential found for this gateway; sign in on the desktop app (or set WORKBUDDY_AUTH_FILE)'
            : `no usable WorkBuddy credential among ${why.total} account(s) for this gateway; sign in again on the desktop app`,
        )
        return
      }
      tried.push(account.label)
      const result = await client.chatStream(account.credential, prepared, controller.signal, conversationKey)
      if (result.ok) {
        // Success is filed by the stream forwarder, the only place that knows
        // when the stream really ended and what it cost.
        if (wantsNonStreaming(raw)) {
          await serveSuccessfulJson(res, account, result, logger, refreshBalance, pool, usageContext, modelId)
          return
        }
        await serveSuccessfulStream(res, account, result, logger, refreshBalance, pool, usageContext)
        return
      }
      // A refusal is filed here because there is no stream to time: the call
      // left the machine and came back refused. Note the early return above,
      // where `pool.acquire` found nothing, records NOTHING - under-reporting
      // one turn beats claiming a request that was never sent.
      usageRecorder?.record({
        channel: 'workbuddy',
        region: region ?? 'cn',
        model: modelId ?? '(none)',
        account: account.label,
        turnId,
        at: Date.now(),
        ok: false,
      })
      last = { kind: result.kind, status: result.status, message: result.message }
      // A dead session is only recoverable when the refresh token still works.
      // `refreshAccount` asks the upstream and reports back: `true` means the
      // token was renewed (retry the request), `false` means the upstream
      // confirmed the credential is revoked. In that case the account is cooled
      // so the next attempt rotates instead of landing on it again — without
      // this, every one of `maxAttempts` hit the same dead account while healthy
      // accounts were never tried.
      if (result.kind === 'session_dead') {
        if (refreshedThisRequest.has(account.id)) {
          // Second refusal from the same account inside one request: a fresh
          // token did not help, so this is an account-state problem, not a stale
          // token. Cool it and spend the rest of the budget elsewhere.
          pool.penalizeCredentialDead(account.id)
          logger?.warn(
            `heybash-xdpool: ${account.label} still refused after a token refresh `
              + `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
          )
          continue
        }
        refreshedThisRequest.add(account.id)
        logger?.warn(`heybash-xdpool: ${account.label} session dead; refreshing token and retrying`)
        const before = account.credential.accessToken
        const recovered = await pool.refreshAccount(account.id, { force: true })
        // A 401 on a token the upstream still hands out refresh credentials for
        // is only "maybe stale". Once the refresh comes back with the SAME token
        // (or fails outright) there is nothing left to try: treat it as dead so
        // the retry budget goes to the other accounts instead of this one.
        if (!recovered || account.credential.accessToken === before) {
          pool.penalizeCredentialDead(account.id)
          logger?.warn(
            `heybash-xdpool: ${account.label} sign-in is no longer valid `
              + `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
          )
        }
        continue
      }
      if (result.kind === 'risk_blocked') {
        pool.penalize(account.id, Date.now() + 30 * 60_000)
        logger?.warn(`heybash-xdpool: ${account.label} is risk-blocked; cooling the account and rotating`)
        continue
      }
      // Credit exhaustion is an ACCOUNT condition, not a model one: every model on
      // that account is dead until its quota resets, so cool the whole account and
      // rotate. Failing the request here would waste the other healthy accounts.
      if (result.kind === 'hard_credit') {
        pool.penalizeExhausted(account.id)
        logger?.warn(
          `heybash-xdpool: ${account.label} has no credits left `
            + `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
        )
        continue
      }
      // A `client` failure (HTTP 400) names no parameter when the upstream
      // leaves `extError.param` empty, which is the usual case — the user then
      // gets "the request parameters do not meet the current model requirements"
      // and nothing else. Log the SHAPE of what we sent (keys and counts only,
      // never message content) so the next occurrence is diagnosable from the
      // log instead of requiring a reproduction.
      if (result.kind === 'client') {
        logger?.warn(
          `heybash-xdpool: ${account.label} rejected the request as invalid `
          + `(model ${modelId ?? '(none)'}) — ${requestShape(raw)}; upstream: ${result.message.slice(0, 300)}`,
        )
      }
      // Other failures are terminal for this request.
      if (result.kind !== 'soft_rate') break
      // Cool only this model on this account; the account's other models stay
      // usable (the upstream explicitly allows switching to another model).
      pool.penalize(account.id, parseRateLimitReset(result.message), modelId)
      logger?.warn(
        `heybash-xdpool: ${account.label} rate-limited on ${modelId ?? '(no model)'} ` +
          `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
      )
    }
    if (last === undefined) {
      writeOpenAIError(res, 500, 'internal', 'chat request exhausted without a result')
      return
    }
    // A context-window overrun has two layers of defence, and this is the inner
    // one. The Harness runs its own `compaction-basic` BEFORE dispatch, driven by
    // the context window each model advertises — but that window is a guess for
    // an upstream routed through a shim, so a prompt can still arrive too large.
    // When it does, compact in place here and retry once; if even that cannot fit,
    // emit the message the Harness classifies as an overflow (see
    // `contextOverflowMessage`) so its OUTER recovery path gets a chance to
    // shrink the history and retry at the agent level.
    //
    // The two layers are complementary, not redundant: this one keeps a single
    // turn alive without the Harness ever seeing a failure, and the outer one
    // survives the case where a shim-side compaction still will not fit.
    if (isContextTooLong(last.message)) {
      const recovered = await recoverFromContextOverrun({
        raw: poolRaw,
        modelId,
        controller,
        region,
        logger,
        client,
        pool,
        maxAttempts,
        acquireAccount: async () => (await acquireForRequest(modelId, conversationKey, controller.signal)).account,
        // Both optional fields are spread only when known — see the note above:
        // `usage` and `contextWindow` are `?:`, so an explicit `undefined` is a
        // different thing from an absent key.
        ...usageContext === undefined ? {} : { usage: usageContext },
        // Spread when known: `contextWindow` is an OPTIONAL field, and under
        // `exactOptionalPropertyTypes` passing an explicit `undefined` is not the
        // same as leaving it out. A missing window means "not published", which is
        // exactly what omitting the field says.
        ...(() => {
          const window = modelId === undefined
            ? undefined
            : catalog.current().find(m => m.id === modelId)?.contextWindow
          return window === undefined ? {} : { contextWindow: window }
        })(),
      })
      if (recovered.ok) {
        if (wantsNonStreaming(raw)) {
          await serveSuccessfulJson(
            res,
            recovered.account,
            recovered.result,
            logger,
            refreshBalance,
            pool,
            usageContext,
            modelId,
          )
          return
        }
        await serveSuccessfulStream(res, recovered.account, recovered.result, logger, refreshBalance, pool, usageContext)
        return
      }
      // The wording is a contract with the Harness; see `contextOverflowMessage`.
      writeOpenAIError(res, 400, 'context_length_exceeded', contextOverflowMessage(modelId, recovered.detail))
      return
    }
    writeOpenAIError(
      res,
      KIND_STATUS[last.kind],
      last.kind,
      `workbuddy upstream ${last.kind} (http ${last.status}) after ${tried.length} account(s) [${tried.join(' → ')}]: ${last.message.slice(0, 400)}`,
    )
  }
  let closing: Promise<void> | undefined
  return {
    ready,
    baseUrl,
    roster,
    token: () => SHARED_SECRET,
    routeLastUsed: async (sessionId, chainId) => {
      if (sessionId === '' || sessionId.length > 1024 || !isComboId(chainId)) return undefined
      const key = `${chainId}:${routingSessionKey(sessionId)}`
      refreshBinding(key)
      const bound = comboAffinities.get(key)
      const row = aggregate?.catalog.findCombo(chainId)
      const last = lastRoutes.get(key)
      const recent = last !== undefined && row?.models.includes(last.member) ? last : undefined
      const id = recent?.member ?? (bound?.confirmed === true ? bound.member : undefined)
      if (id === undefined || row === undefined || !row.models.includes(id)) return undefined
      const member = resolveComboMember(id, {
        pool: catalog.current(),
        aggregate: aggregate?.catalog.providerRows() ?? [],
        host: channels === undefined ? [] : await channels.rows(),
      })
      if (member === undefined) return undefined
      const channel = member.host === true
        ? member.channel === 'xdpool-global' ? 'WorkBuddy 国际版' : REGISTERED_CHANNELS.find(value => value.id === member.channel)?.name ?? member.channel ?? 'Channel'
        : member.aggregate
          ? getProvider(member.providerId ?? '')?.name ?? member.providerId ?? 'Provider'
          : 'WorkBuddy 国内版'
      return { channel, model: member.name, ...(recent?.decode === undefined ? {} : { decode: recent.decode }) }
    },
    close: () => closing ??= new Promise<void>((resolve, reject) => {
        server.close(() => {
          void Promise.all([...comboSessionLocks.values()]).then(() => { routeState?.close(); resolve() }, reject)
        })
        server.closeAllConnections()
        server.once('error', reject)
      }),
  }
}
/**
 * Build the overflow message the Harness must recognize.
 *
 * This is deliberately NOT free-form prose. `dsh-compaction-basic` decides
 * whether to compact-and-retry by running the text that reaches it through
 * `isContextWindowExceededError()` (`@deepseek-ai/dsh-llm`), whose matcher
 * accepts only specific phrasings:
 *
 *   - `context_length_exceeded` / `context window exceeded`
 *   - `maximum context length`
 *   - `<input|prompt|request|messages> too large|long for ... context`
 *   - `<input|prompt|request> exceeds the ... context window`
 *
 * The obvious friendly sentence ("the conversation exceeds this model's
 * context window") matches NONE of them, and neither does the WorkBuddy
 * upstream's own "input length too long" / code 11115. Emitting either meant
 * the Harness saw an unclassifiable 400, skipped its recovery path, and
 * surfaced a dead turn — the bug this function exists to prevent.
 *
 * The leading clause carries the machine-matched wording; the trailing clause
 * is what a human reads. Keep both in sync with
 * `tests/context-overflow-contract.test.ts`.
 */
export function contextOverflowMessage(modelId: string | undefined, detail = ''): string {
  const subject = modelId === undefined ? 'the model' : `model ${modelId}`
  const note = detail === '' ? '' : ` (${detail})`
  return `This model's maximum context length was exceeded: the prompt is too large for `
    + `${subject}, and the conversation could not be compacted in place${note}. `
    + `Compact the conversation, or start a new chat.`
}
/**
 * Where one SSE frame ends inside a buffer.
 *
 * Both offsets come back because a frame's CONTENT ends before its SEPARATOR
 * does: the stripper inspects the content to decide whether the frame is the
 * gateway's usage trailer, while the host still needs the separator to keep
 * the stream well-formed.
 */
function frameSpan(buf: Buffer): { contentEnd: number; frameEnd: number } | undefined {
  const bare = buf.indexOf('\n\n')
  const crlf = buf.indexOf('\r\n\r\n')
  if (bare === -1 && crlf === -1) return undefined
  if (crlf !== -1 && (bare === -1 || crlf < bare)) return { contentEnd: crlf, frameEnd: crlf + 4 }
  return { contentEnd: bare, frameEnd: bare + 2 }
}
/**
 * The identity one logical turn is filed under, plus where its calls land.
 *
 * Shared by the first try and by the context-overrun retry on purpose: compacting
 * and sending again is another PHYSICAL call for the SAME user request, and
 * billing it as a second turn would overstate how much the user asked for.
 */
/** Commit only a complete member answer, so a fallback never mixes model output. */
function writeBufferedRouteReply(res: ServerResponse, raw: string, model: string, frames: readonly string[], stripUsage = false): void {
  if (wantsNonStreaming(raw)) {
    writeJson(res, 200, bufferedFramesToCompletion(frames, model))
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  for (const payload of frames) {
    if (!stripUsage || inspectSseFrame(`data: ${payload}`)?.usageOnly !== true) res.write(`data: ${payload}\n\n`)
  }
  res.end('data: [DONE]\n\n')
}

async function collectRoutedPoolFrames(
  response: Response,
  signal: AbortSignal,
  tracker: StreamTracker,
  onOutput: (phase: ModelOutputPhase) => void,
): Promise<string[]> {
  if (response.body === null) throw new Error('WorkBuddy returned no response body')
  const frames: string[] = []
  let done = false
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  const consume = (buffer: Buffer): Buffer => {
    const { payloads, rest } = drainSsePayloads(buffer)
    for (const payload of payloads) {
      if (payload === '[DONE]') { done = true; break }
      observeRoutePayload(payload, onOutput)
      const inspected = inspectSseFrame(`data: ${payload}`)
      if (inspected !== undefined) tracker.observe(inspected.parsed)
      frames.push(payload)
    }
    return rest
  }
  const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0], { signal })
  for await (const chunk of source) {
    tracker.markFirstByte()
    pending = consume(Buffer.concat([pending, chunk as Buffer]))
    if (done) break
  }
  signal.throwIfAborted()
  if (!done && pending.length > 0) consume(Buffer.concat([pending, Buffer.from('\n\n')]))
  if (!done) throw new Error('WorkBuddy stream ended without a completion marker')
  return frames
}

interface UsageContext {
  recorder: UsageRecorder
  /** `cn` or `global`; the panel groups by gateway. */
  region: string
  /** The model id the request asked for. */
  model: string
  /** Identifies the user request, shared across retries. */
  turnId: string
}
/**
 * Serve one already-successful upstream stream as an SSE response.
 *
 * Extracted so the context-overrun recovery path reuses the exact same
 * bookkeeping (noteServed + background balance refresh) as a first-try hit.
 *
 * The usage trailer is stripped here rather than never requested: the panel is
 * built from those numbers, so asking for them and then dropping the frames the
 * host did not ask for costs one filter and keeps the forwarded stream
 * byte-identical to what the host would have received without it.
 */
async function serveSuccessfulStream(
  res: ServerResponse,
  account: WorkBuddyAccount,
  result: Extract<ChatStreamResult, { ok: true }>,
  logger: ShimLogger | undefined,
  refreshBalance: (account: WorkBuddyAccount) => Promise<void>,
  pool: WorkBuddyAccountPool,
  usage: UsageContext | undefined,
  onSuccess?: () => void,
  onFailure?: (error?: unknown) => void,
): Promise<void> {
  logger?.info?.(`heybash-xdpool: served by ${account.label}`)
  // Only now is this account the one actually serving the user: a request
  // that failed over to another account must not mark the tried one as used.
  pool.noteServed(account.id)
  // Refresh the balance in the background so the reserved-credit floor has a
  // fresh reading. Deliberately NOT awaited: the response is already ready and
  // a balance lookup must never delay the user's stream.
  void refreshBalance(account)
  // Same treatment for the deadline `expiry` mode sorts on, which ages out even
  // while the pool is busy. The pool owns every guard (no client, dead sign-in,
  // already reading, nothing to learn), so this is only the request-path nudge
  // that makes the TTL recoverable without a timer of its own. It writes the
  // deadline only, never the balance, so it cannot move an account across its
  // reserve floor (S7).
  if (pool.expiryReadingOf(account.id).stale) pool.warmExpiryReadingFor(account.id)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const tracker = new StreamTracker(Date.now())
  let recorded = false
  /**
   * File this call exactly once.
   *
   * Reached from the filter's flush AND from the upstream error handler, and an
   * upstream stream that dies mid-flight can reach both, so the flag is what
   * keeps one physical call from being counted twice. A stream that broke is
   * recorded as failed: the host got a 200 and then an answer that stops
   * halfway, which is a failed turn from the user's side of the wire.
   */
  const finish = (ok: boolean, error?: unknown): void => {
    if (recorded) return
    recorded = true
    if (ok) onSuccess?.()
    else onFailure?.(error)
    if (usage?.recorder === undefined) return
    usage.recorder.record({
      channel: 'workbuddy',
      region: usage.region,
      model: usage.model,
      account: account.label,
      turnId: usage.turnId,
      at: Date.now(),
      ok,
      ...(tracker.ttftMs === undefined ? {} : { ttftMs: tracker.ttftMs }),
      ...(tracker.decodeMs === undefined ? {} : { decodeMs: tracker.decodeMs }),
      ...(tracker.usage === undefined ? {} : { usage: tracker.usage }),
    })
  }
  let sawDone = false
  // Forwarded BYTE FOR BYTE: a frame is sliced by offset and the original buffer
  // is pushed, never decoded and re-encoded. Decoding here would risk a U+FFFD at
  // a split boundary, and one replacement character in the middle of an answer is
  // a bug the user reads but the logs cannot explain.
  let pending = Buffer.alloc(0)
  const strip = new Transform({
    transform(this: Transform, chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
      // Idempotent: the tracker keeps the earliest byte, so calling it per chunk
      // costs nothing beyond one Date.now() and cannot skew the measurement.
      tracker.markFirstByte(Date.now())
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk])
      const keep: Buffer[] = []
      for (;;) {
        const span = frameSpan(pending)
        if (span === undefined) break
        const frame = pending.subarray(0, span.contentEnd).toString('utf8')
        const seen = inspectSseFrame(frame)
        if (seen === undefined) {
          keep.push(pending.subarray(0, span.frameEnd))
        } else {
          // Feed usage from EVERY frame that carries it, not only from the
          // trailer: a gateway that reports usage on its last content chunk
          // instead of a separate trailer frame would otherwise look like it
          // reported nothing at all. Observing never decides deletion - only
          // `usageOnly` does, and a content frame is never dropped.
          tracker.observe(seen.parsed)
          if (!seen.usageOnly) keep.push(pending.subarray(0, span.frameEnd))
        }
        pending = pending.subarray(span.frameEnd)
      }
      if (keep.length === 0) return done()
      this.push(keep.length === 1 ? keep[0] : Buffer.concat(keep))
      done()
    },
    flush(done: (error?: Error | null) => void): void {
      // A trailing fragment with no blank line is still the user's text, and the
      // host reads end-of-stream as the end of the answer. Dropping it would
      // silently truncate the last words of every reply.
      if (pending.length > 0) this.push(pending)
      tracker.finish(Date.now())
      finish(sawDone)
      done()
    },
  })
  const body = Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])
  body.on('data', (chunk: Buffer) => {
    if (chunk.includes('[DONE]')) sawDone = true
  })
  body.on('error', (error: unknown) => {
    logger?.warn('heybash-xdpool: upstream stream failed mid-flight', error)
    finish(false, error)
    if (!sawDone && res.writable) res.end('data: [DONE]\n\n')
  })
  body.pipe(strip).pipe(res)
}
/**
 * Answer one already-successful upstream stream as a single JSON document.
 *
 * The pool lane asks for SSE (`prepareChatBody` forces it), so the only way to
 * honour `stream: false` is to consume the whole body here and reassemble it.
 * Nothing is written until the body completes, which is also why a mid-flight
 * failure can still become a proper HTTP error instead of a 200 that ends in a
 * truncated answer.
 *
 * The bookkeeping deliberately mirrors `serveSuccessfulStream`: same
 * `noteServed`, same background balance refresh, same once-only usage filing —
 * a turn must not cost differently depending on how the caller asked to read it.
 */
async function serveSuccessfulJson(
  res: ServerResponse,
  account: WorkBuddyAccount,
  result: Extract<ChatStreamResult, { ok: true }>,
  logger: ShimLogger | undefined,
  refreshBalance: (account: WorkBuddyAccount) => Promise<void>,
  pool: WorkBuddyAccountPool,
  usage: UsageContext | undefined,
  modelId: string | undefined,
  onSuccess?: () => void,
  onFailure?: (error?: unknown) => void,
): Promise<void> {
  logger?.info?.(`heybash-xdpool: served by ${account.label} (non-streaming)`)
  pool.noteServed(account.id)
  void refreshBalance(account)
  const tracker = new StreamTracker(Date.now())
  const turn = createTurnAccumulator(modelId)
  let recorded = false
  const finish = (ok: boolean): void => {
    if (recorded) return
    recorded = true
    if (ok) onSuccess?.()
    else onFailure?.(failure)
    if (usage?.recorder === undefined) return
    usage.recorder.record({
      channel: 'workbuddy',
      region: usage.region,
      model: usage.model,
      account: account.label,
      turnId: usage.turnId,
      at: Date.now(),
      ok,
      ...(tracker.ttftMs === undefined ? {} : { ttftMs: tracker.ttftMs }),
      ...(tracker.decodeMs === undefined ? {} : { decodeMs: tracker.decodeMs }),
      ...(tracker.usage === undefined ? {} : { usage: tracker.usage }),
    })
  }
  /**
   * Explicitly `Buffer<ArrayBufferLike>`: `Buffer.alloc(0)` infers
   * `Buffer<ArrayBuffer>`, and `Buffer.concat` widens to `ArrayBufferLike`, so the
   * assignment back into `buffer` fails under strict lib types. Annotating the accumulator
   * once is clearer than casting at each of the two assignments.
   */
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  let failure: unknown
  try {
    for await (const chunk of Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])) {
      tracker.markFirstByte(Date.now())
      buffer = buffer.length === 0 ? Buffer.from(chunk as Buffer) : Buffer.concat([buffer, chunk as Buffer])
      const drained = drainSsePayloads(buffer)
      buffer = drained.rest
      for (const payload of drained.payloads) foldPayload(turn, payload)
    }
    // A trailing fragment without a blank line is still the last words of the
    // answer; dropping it would truncate every reply that ends without one.
    if (buffer.length > 0) {
      for (const line of buffer.toString('utf8').split(/\r?\n/u)) {
        const trimmed = line.trim()
        if (trimmed.startsWith('data:')) foldPayload(turn, trimmed.slice(5).trim())
      }
    }
    tracker.finish(Date.now())
    if (turn.usage !== undefined) tracker.usage = turn.usage
  } catch (error: unknown) {
    failure = error
    logger?.warn('heybash-xdpool: non-streaming reassembly failed mid-flight', error)
  }
  if (failure !== undefined) {
    finish(false)
    if (!res.headersSent) {
      writeOpenAIError(
        res,
        502,
        'upstream_stream_error',
        `the upstream stream broke before the answer completed: `
          + `${failure instanceof Error ? failure.message : String(failure)}`,
      )
    } else if (res.writable) res.end()
    return
  }
  finish(true)
  if (!res.headersSent) writeJson(res, 200, turnToCompletion(turn))
  else if (res.writable) res.end()
}
export interface RecoverOptions {
  raw: string
  modelId: string | undefined
  controller: AbortController
  region: WorkBuddyRegion | undefined
  logger: ShimLogger | undefined
  client: WorkBuddyUpstreamClient
  pool: WorkBuddyAccountPool
  maxAttempts: number
  /** Re-check live pricing before each compaction call; absent keeps the reserve. */
  acquireAccount?: () => Promise<WorkBuddyAccount | undefined>
  /** True context window for the model, so the budget fits the real limit. */
  contextWindow?: number
  /**
   * Where this retry's calls are filed.
   *
   * Carried in rather than minted here so the compaction retry shares the
   * original turn's identity: compacting and sending again is another PHYSICAL
   * call for the SAME user request.
   */
  usage?: UsageContext
}
export type RecoverResult =
  | { ok: true; account: WorkBuddyAccount; result: Extract<ChatStreamResult, { ok: true }> }
  | { ok: false; detail: string }
/**
 * Compact an over-long conversation and retry it once.
 *
 * Strategy, in order:
 *  1. drop the oldest turns, keeping system messages and the newest exchange;
 *  2. ask the model to summarise the dropped turns and splice that summary in;
 *  3. hard-truncate as a last resort.
 *
 * Returns `ok: false` only when even a truncated prompt still overran — the
 * caller then surfaces the original actionable 400.
 */
async function recoverFromContextOverrun(options: RecoverOptions): Promise<RecoverResult> {
  const { raw, modelId, controller, region, logger, client, pool, maxAttempts, usage } = options
  const parsed = client.parseChatBody(raw)
  if (parsed === undefined) return { ok: false, detail: 'request body was not parseable JSON' }
  const rawMessages = parsed['messages']
  if (!Array.isArray(rawMessages)) return { ok: false, detail: 'request carried no messages array' }
  const messages = rawMessages.filter(
    (value): value is ChatMessage => typeof value === 'object' && value !== null && !Array.isArray(value),
  )
  if (messages.length === 0) return { ok: false, detail: 'request carried no usable messages' }
  // The upstream reports the overrun but not the window size, so the budget has
  // to be derived from evidence rather than from the catalog alone.
  const overrunTokens = estimateMessagesTokens(messages)
  // Use the model's REAL context window when known (from the catalog); only
  // fall back to half the prompt when it is unknown.
  //
  // …but NEVER trust it as an upper bound, which is the bug this fixes: the
  // catalog advertises `deepseek-v4.1-flash` at 1M, so the budget computed to
  // 0.8 * 1M - 2048 = 797952 while the rejected prompt was already 791793
  // tokens. Compacting "to" a target LARGER than the prompt changed nothing, the
  // retry overran again, and the log line looked like the recovery had run.
  //
  // The prompt in hand just overran, so it is a hard, EVIDENCE-BASED ceiling:
  // whatever the catalog claims, the budget must sit meaningfully below it.
  const realWindow = options.contextWindow
  const fromWindow = realWindow !== undefined && realWindow > 0
    ? Math.max(512, Math.floor(realWindow * 0.8) - 2048)
    : Number.POSITIVE_INFINITY
  // Half the failing prompt: its size is known to be too big, so halving it both
  // guarantees real shrinkage and leaves headroom for the answer.
  const fromOverrun = Math.max(512, Math.floor(overrunTokens / 2))
  const budget = Math.min(fromWindow, fromOverrun)
  logger?.warn(
    `heybash-xdpool: context overrun on ${modelId ?? '(no model)'} `
      + `(~${overrunTokens} tokens, catalog window ${realWindow ?? 'unknown'}); `
      + `compacting to ~${budget} and retrying once`,
  )
  let summary: string | undefined
  let compacted: ChatMessage[] = messages
  let compactionDetail = ''
  try {
    const summariser = await (options.acquireAccount?.() ?? pool.acquire(modelId, region))
    if (summariser === undefined) {
      compactionDetail = 'no account available to summarise with'
    } else {
      const outcome = await compactWithSummary(
        messages,
        { budget, keepRecent: 6 },
        {
          complete: async (request, signal) => {
            const body = client.buildChatBody(
              { ...parsed, stream: true, max_tokens: Math.max(256, Math.floor(budget / 2)) },
              request,
              region ?? 'cn',
            )
            return await client.completeChat(
              summariser.credential,
              body,
              signal ?? controller.signal,
              conversationKeyOf(raw),
            )
          },
        },
        controller.signal,
      )
      compacted = outcome.messages
      summary = outcome.summary
      if (outcome.skipped !== undefined) compactionDetail = outcome.skipped
    }
  } catch (error: unknown) {
    // Summarisation is best-effort; fall through to truncation.
    compactionDetail = `summarisation failed: ${String(error)}`
  }
  // Whatever the summariser managed, make sure the prompt now fits.
  if (estimateMessagesTokens(compacted) > budget) {
    compacted = hardTruncate(compacted, budget).messages
  }
  if (summary === undefined && estimateMessagesTokens(compacted) >= overrunTokens) {
    return { ok: false, detail: compactionDetail === '' ? 'compaction could not reduce the prompt' : compactionDetail }
  }
  const retryBody = client.buildChatBody(parsed, compacted, region ?? 'cn')
  const tried: string[] = []
  // Same one-refresh-per-request rule as the main loop (issue #68).
  const refreshedThisRequest = new Set<string>()
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (controller.signal.aborted) return { ok: false, detail: 'client disconnected' }
    const account = await (options.acquireAccount?.() ?? pool.acquire(modelId, region))
    if (account === undefined) return { ok: false, detail: 'no account available after compaction' }
    tried.push(account.label)
    const result = await client.chatStream(
      account.credential,
      retryBody,
      controller.signal,
      conversationKeyOf(raw),
    )
    if (!result.ok) {
      // A refusal is filed like any other failed physical call. The success
      // below deliberately is NOT: that one is filed by the forwarder when the
      // stream ends, so filing it here too would count the same call twice.
      usage?.recorder.record({
        channel: 'workbuddy',
        region: usage.region,
        model: usage.model,
        account: account.label,
        turnId: usage.turnId,
        at: Date.now(),
        ok: false,
      })
    }
    if (result.ok) {
      logger?.info?.(
        `heybash-xdpool: recovered from context overrun on ${modelId ?? '(no model)'} `
          + `(summarised: ${summary === undefined ? 'no' : 'yes'})`,
      )
      return { ok: true, account, result }
    }
    if (isContextTooLong(result.message)) {
      // Still too long even after compaction: give up rather than loop.
      return { ok: false, detail: 'prompt still exceeded the window after compaction' }
    }
    if (result.kind === 'session_dead') {
      // Same rule as the main loop (issue #68): one refresh per request, and a
      // second refusal is an account-state verdict rather than a stale token.
      if (refreshedThisRequest.has(account.id)) {
        pool.penalizeCredentialDead(account.id)
        continue
      }
      refreshedThisRequest.add(account.id)
      const before = account.credential.accessToken
      const recovered = await pool.refreshAccount(account.id, { force: true })
      if (!recovered || account.credential.accessToken === before) pool.penalizeCredentialDead(account.id)
      continue
    }
    if (result.kind === 'hard_credit') {
      pool.penalizeExhausted(account.id)
      continue
    }
    if (result.kind === 'risk_blocked') {
      pool.penalize(account.id, Date.now() + 30 * 60_000)
      continue
    }
    if (result.kind === 'soft_rate') {
      pool.penalize(account.id, parseRateLimitReset(result.message), modelId)
      continue
    }
    return { ok: false, detail: `upstream ${result.kind} after compaction` }
  }
  return { ok: false, detail: `no account served the compacted request (tried ${tried.length})` }
}
