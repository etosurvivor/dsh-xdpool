import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const adapterStart = pack.indexOf('var TraeAdapter = class')
function section(start: string, end: string, from = 0): string {
  const first = pack.indexOf(start, from)
  const last = pack.indexOf(end, first + start.length)
  if (first < 0 || last < 0) throw new Error(`Missing TRAE implementation: ${start}`)
  return pack.slice(first, last)
}

class FixtureLlmError extends Error {
  constructor(message: string, readonly code: string, readonly facts?: { status: number; providerRetryAfterMs?: number }) {
    super(message)
  }
}

const FixtureAdapter = new Function('deps', `
  const {
    LlmError8, isTraeExpired, serializeTraeMessages, clampTraeMaxTokens,
    transformToSOLOBody, reportLedgerAccount, isReasoningLoopGuardEnabled,
    createBlankReasoningSuppressor, readWithIdleTimeout
  } = deps;
  ${section('function parseTraeSSELine(', 'function normalizeTraeToolCalls(')}
  ${section('var SESSION_DEAD_MARKERS =', '// vendor/channel-pack/src/trae-adapter.ts')}
  ${section('function resolveFirstTokenTimeoutMs5()', 'var TRAE_MACHINE_ID_ROTATE_EVERY')}
  ${section('function errorDetail5(', 'function traeDisplayName(')}
  ${section('function parseRetryAfterMs(', 'function retryAfterMsFromRecord(')}
  ${section('var QODER_BILLING_UTC_OFFSET_MS', 'function looksLikeBillingError(')}
  return class {
    ${section('  async *stream(options)', '  /** 发起一次 chat 请求', adapterStart)}
    ${section('  async *consumeSse(', '\n};\nfunction registerTraeLlm', adapterStart)}
  }
`)({
  LlmError8: FixtureLlmError,
  isTraeExpired: () => false,
  serializeTraeMessages: () => [],
  clampTraeMaxTokens: () => undefined,
  transformToSOLOBody: (body: unknown) => body,
  reportLedgerAccount: () => {},
  isReasoningLoopGuardEnabled: () => false,
  createBlankReasoningSuppressor: () => ({}),
  readWithIdleTimeout: (reader: ReadableStreamDefaultReader) => reader.read(),
}) as new () => { stream(options: { model: string; messages: unknown[] }): AsyncIterable<unknown> }

function setup(response: Response, accounts: { enabled: boolean; modelRateLimits?: Record<string, number> }[] = []) {
  const send = vi.fn(async () => response)
  const updateModelRateLimit = vi.fn(async () => {})
  const pickNext = vi.fn(async () => undefined)
  const refresh = vi.fn(async () => {})
  const resolveCredential = vi.fn(async (): Promise<{ access_token: string } | undefined> => ({ access_token: 'fixture-credential' }))
  const adapter = Object.assign(new FixtureAdapter(), {
    product: { id: 'trae' },
    send,
    maxModeFor: () => false,
    channelFor: () => 'test',
    ensureRemoteModels: async () => {},
    options: {
      resolveCredential, refresh,
      accountPool: {
        listAccountsByProvider: () => accounts,
        findAccountIdByCredential: async () => 'test-account',
        getAvailableAccount: pickNext,
        updateModelRateLimit,
      },
    },
  })
  const ask = async () => { for await (const _ of adapter.stream({ model: 'flash', messages: [] })) { /* consume */ } }
  return { ask, send, pickNext, updateModelRateLimit, refresh, resolveCredential }
}

it.each([
  ['HTTP 429', () => new Response('rate limit', { status: 429, headers: { 'Retry-After': '90' } })],
  ['SSE code 4011', () => new Response('event:error\ndata:{"code":4011,"message":"requests have exceeded the rate limit"}\n\n',
    { headers: { 'Retry-After': '90' } })],
])('preserves %s and observes Retry-After without another upstream request', async (_label, response) => {
  const now = Date.now()
  const x = setup(response())
  await expect(x.ask()).rejects.toMatchObject({ code: 'RATE_LIMIT', facts: { status: 429, providerRetryAfterMs: 90_000 } })
  expect(x.send).toHaveBeenCalledTimes(1)
  expect(x.pickNext).not.toHaveBeenCalled()
  expect(x.updateModelRateLimit).toHaveBeenCalledTimes(1)
  const [account, model, until] = x.updateModelRateLimit.mock.calls[0] as unknown as [string, string, number]
  expect([account, model]).toEqual(['test-account', 'flash'])
  expect(until).toBeGreaterThanOrEqual(now + 90_000)
})

it('reports cooling separately when all enabled accounts are waiting', async () => {
  const now = Date.now()
  const x = setup(new Response('unused'), [
    { enabled: true, modelRateLimits: { flash: now + 60_000 } },
    { enabled: true, modelRateLimits: { flash: now + 120_000 } },
    { enabled: false },
  ])
  await expect(x.ask()).rejects.toMatchObject({ code: 'RATE_LIMIT', facts: { status: 429 } })
  expect(x.resolveCredential).not.toHaveBeenCalled()
  expect(x.refresh).not.toHaveBeenCalled()
  expect(x.send).not.toHaveBeenCalled()
})

it('waits for the next UTC+8 day on 4011 when no retry time is supplied', async () => {
  const now = Date.parse('2026-12-11T10:00:00+08:00')
  const reset = Date.parse('2026-12-12T00:00:00+08:00')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    const x = setup(new Response('event:error\ndata:{"code":4011}\n\n'))
    await expect(x.ask()).rejects.toMatchObject({
      code: 'RATE_LIMIT', message: expect.stringContaining('今日问答用量已达上限'),
      facts: { status: 429, providerRetryAfterMs: reset - now },
    })
    expect(x.updateModelRateLimit).toHaveBeenCalledWith('test-account', 'flash', reset)
  } finally {
    clock.mockRestore()
  }
})

it('still reports a missing login when there is neither a credential nor a cooldown', async () => {
  const x = setup(new Response('unused'))
  x.resolveCredential.mockResolvedValue(undefined)
  await expect(x.ask()).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
  expect(x.send).not.toHaveBeenCalled()
})
