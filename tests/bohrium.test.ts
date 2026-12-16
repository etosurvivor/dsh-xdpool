import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  BOHRIUM_CHAT_PATH,
  BOHRIUM_MODELS_PATH,
  BOHRIUM_PROVIDER_ID,
  BOHRIUM_PROVIDER_NAME,
  normalizeBohriumModels,
} from '../src/bohrium-protocol.ts'
import { readBohriumSession } from '../src/bohrium-local-session.ts'
import { bohriumCatalog, bohriumChatStream, bohriumWallet } from '../src/bohrium-upstream.ts'
import { BohriumHostAdapter } from '../src/bohrium-host-adapter.ts'
import { UsageRecorder, parseUsage } from '../src/stats.ts'
import { loginKindOf, canStartLoginInPlace } from '../src/client/login-routes.ts'

/** Build a WKWebView-shaped `ItemTable` database at `dir`. */
function writeLocalStorage(dir: string, rows: Record<string, string | Buffer>): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'localstorage.sqlite3')
  const database = new DatabaseSync(file)
  database.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB NOT NULL ON CONFLICT FAIL)')
  const insert = database.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)')
  for (const [key, value] of Object.entries(rows)) {
    insert.run(key, typeof value === 'string' ? Buffer.from(value, 'utf16le') : value)
  }
  database.close()
  return file
}

/** A JWT-shaped token whose payload carries the vendor's identity claims. */
function fakeToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.signature`
}

const liveToken = fakeToken({
  exp: Math.floor(Date.now() / 1000) + 86_400,
  identity: { userId: 4816950, orgId: 4808520, env: 'prod', userType: 'bohrVersion' },
})
const expiredToken = fakeToken({
  exp: Math.floor(Date.now() / 1000) - 60,
  identity: { userId: 4816950, orgId: 4808520 },
})

/** One model row close to what the live gateway answers. */
const SAMPLE_MODELS = {
  object: 'list',
  data: [
    { id: 'standard', api: 'chat_completions', name: '标准', hidden: false, context_window: 1_000_000,
      max_output_tokens: 384_000, input: ['text'], reasoning_efforts: ['low', 'medium', 'high'],
      presentation: { visible: false, sortOrder: 0 } },
    { id: 'vision', api: 'chat_completions', hidden: true, name: '读图', context_window: 1_050_000,
      max_output_tokens: 128_000, input: ['text', 'image'], reasoning_efforts: ['low', 'high'],
      presentation: { visible: false } },
    { id: 'dsflash-high', api: 'chat_completions', hidden: false, name: 'DeepSeek V4.1 Flash 1214',
      context_window: 1_000_000, max_output_tokens: 384_000, input: ['text'],
      reasoning_effort: 'high', reasoning_efforts: ['low', 'high', 'max'],
      presentation: { visible: true, name: 'DeepSeek V4.1 Flash 1214', badge: '上新 · 限时折扣',
        description: '快速处理日常问答', sortOrder: 10, usageMultiplier: 0.11 } },
    { id: 'kimi-k3', api: 'chat_completions', hidden: false, name: 'Kimi K3', context_window: 1_050_000,
      max_output_tokens: 128_000, input: ['text', 'image'], reasoning_effort: 'high',
      reasoning_efforts: ['low', 'high', 'max'],
      presentation: { visible: true, sortOrder: 30, usageMultiplier: 2 } },
    { id: 'app-audit-dsflash-high', api: 'chat_completions', hidden: true, name: 'audit',
      context_window: 1_000_000, input: ['text'], reasoning_efforts: ['low', 'high'],
      presentation: { visible: false } },
    { id: 'response-only', api: 'responses', hidden: false, name: 'Responses only',
      context_window: 128_000, input: ['text'], reasoning_efforts: [],
      presentation: { visible: true } },
  ],
}

/** A body whose chunks can be fed one by one into a `Response`. */
function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const CHAT_FRAMES = [
  ': heartbeat\n\n',
  'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":null,"reasoning_content":""},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{"content":null,"reasoning_content":"先想"},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{"content":"你","reasoning_content":null},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{"content":"好","reasoning_content":null},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: {"choices":[],"usage":{"prompt_tokens":308,"completion_tokens":25,"total_tokens":333,"prompt_tokens_details":{"cached_tokens":100},"completion_tokens_details":{"reasoning_tokens":11}}}\n\n',
  'data: [DONE]\n\n',
]

const TOOL_FRAMES = [
  ': heartbeat\n\n',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_abc","type":"function","function":{"name":"get_time","arguments":"{\\"city\\""}}]},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"杭州\\"}"}}]},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
  'data: [DONE]\n\n',
]

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the model catalogue normaliser', () => {
  const models = normalizeBohriumModels(SAMPLE_MODELS)

  it('keeps only the visible chat models the client offers', () => {
    expect(models.map(model => model.id)).toEqual(['dsflash-high', 'kimi-k3'])
  })

  it('carries the window, output ceiling, modalities and effort ladder', () => {
    const flash = models[0]
    expect(flash).toMatchObject({
      id: 'dsflash-high',
      name: 'DeepSeek V4.1 Flash 1214',
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
      input: ['text'],
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      multiplier: 0.11,
    })
    expect(flash?.description).toContain('上新 · 限时折扣')
    expect(models[1]?.input).toEqual(['text', 'image'])
  })

  it('ignores hidden, invisible and non-chat rows', () => {
    expect(models.some(model => model.id === 'standard')).toBe(false)
    expect(models.some(model => model.id === 'vision')).toBe(false)
    expect(models.some(model => model.id === 'app-audit-dsflash-high')).toBe(false)
    expect(models.some(model => model.id === 'response-only')).toBe(false)
  })
})

describe('reading the local desktop client session', () => {
  it('returns the token, identity and expiry from scix-auth:prod', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bohrium-local-'))
    try {
      const file = writeLocalStorage(dir, {
        'scix-auth:prod': JSON.stringify({ state: { token: liveToken, userId: '4816950', isLoggedIn: true }, version: 0 }),
        'scix-auth-token:prod': liveToken,
      })
      const session = readBohriumSession({ file })
      expect(session?.token).toBe(liveToken)
      expect(session?.userId).toBe('4816950')
      expect(session?.orgId).toBe('4808520')
      expect(session?.expiresAt).toBeGreaterThan(Date.now())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the raw token key when the auth document is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bohrium-local-'))
    try {
      const file = writeLocalStorage(dir, { 'scix-auth-token:prod': liveToken })
      expect(readBohriumSession({ file })?.token).toBe(liveToken)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports no session when the client signed out or the token expired', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bohrium-local-'))
    try {
      const signedOut = writeLocalStorage(join(dir, 'out'), {
        'scix-auth:prod': JSON.stringify({ state: { token: liveToken, userId: '4816950', isLoggedIn: false }, version: 0 }),
      })
      expect(readBohriumSession({ file: signedOut })).toBeUndefined()
      const expired = writeLocalStorage(join(dir, 'expired'), {
        'scix-auth:prod': JSON.stringify({ state: { token: expiredToken, userId: '4816950', isLoggedIn: true }, version: 0 }),
      })
      expect(readBohriumSession({ file: expired })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('finds the database under a WKWebView tree and never writes to it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bohrium-local-'))
    try {
      const nested = join(dir, 'WebsiteData', 'Default', 'hash-a', 'hash-a', 'LocalStorage')
      mkdirSync(nested, { recursive: true })
      const file = join(nested, 'localstorage.sqlite3')
      writeLocalStorage(nested, {
        'scix-auth:prod': JSON.stringify({ state: { token: liveToken, userId: '4816950', isLoggedIn: true }, version: 0 }),
      })
      const before = readFileSync(file)
      expect(readBohriumSession({ file })?.token).toBe(liveToken)
      expect(readFileSync(file).equals(before)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the upstream client', () => {
  it('lists the models with the bearer from the client session', async () => {
    const fetchMock = vi.fn(async () => Response.json(SAMPLE_MODELS))
    vi.stubGlobal('fetch', fetchMock)
    const catalog = await bohriumCatalog(liveToken)
    expect(catalog.models.map(model => model.id)).toEqual(['dsflash-high', 'kimi-k3'])
    expect(catalog.error).toBeUndefined()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain(BOHRIUM_MODELS_PATH)
    expect((init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${liveToken}`)
  })

  it('turns a 401 into an error with the status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 401, error: { message: 'unauthenticated' } }), { status: 401 })))
    const catalog = await bohriumCatalog(liveToken)
    expect(catalog.models).toEqual([])
    expect(catalog.status).toBe(401)
  })

  it('streams text, reasoning, usage and finish from OpenAI-shaped SSE', async () => {
    const fetchMock = vi.fn(async () => sseResponse(CHAT_FRAMES))
    vi.stubGlobal('fetch', fetchMock)
    const events = []
    for await (const event of bohriumChatStream({
      token: liveToken, model: 'dsflash-high', messages: [{ role: 'user', content: '你好' }],
      signal: new AbortController().signal,
    })) events.push(event)
    expect(events.filter(event => event.type === 'text')).toEqual([
      { type: 'text', text: '你' }, { type: 'text', text: '好' },
    ])
    expect(events.filter(event => event.type === 'reasoning')).toEqual([{ type: 'reasoning', text: '先想' }])
    expect(events.find(event => event.type === 'usage')).toEqual({
      type: 'usage', usage: { input: 308, output: 25, cached: 100, reasoning: 11, total: 333 },
    })
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'stop' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain(BOHRIUM_CHAT_PATH)
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'dsflash-high', stream: true })
  })

  it('collects tool-call fragments and the tool finish reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(TOOL_FRAMES)))
    const events = []
    for await (const event of bohriumChatStream({
      token: liveToken, model: 'dsflash-high', messages: [], signal: new AbortController().signal,
    })) events.push(event)
    expect(events.filter(event => event.type === 'tool-call')).toEqual([
      { type: 'tool-call', index: 0, id: 'call_abc', name: 'get_time', argumentsDelta: '{"city"' },
      { type: 'tool-call', index: 0, argumentsDelta: ':"杭州"}' },
    ])
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'tool_calls' })
  })

  it('reads photon quota and membership into one wallet', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/benefits/quota/info')) {
        return Response.json({ code: 0, data: { total: 13999, quotaTotal: 4000, quotaAvailable: 3999, extraTotal: 10000, userType: 'bohrVersion' } })
      }
      return Response.json({ code: 0, data: { level: 'Plus', expireDate: '2027-01-16', photonNumber: 4000, isFree: true } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const wallet = await bohriumWallet(liveToken)
    expect(wallet).toMatchObject({ total: 13999, quotaTotal: 4000, quotaAvailable: 3999, extraTotal: 10000, photonNumber: 4000, level: 'Plus' })
  })
})

describe('the host adapter', () => {
  const session = { token: liveToken, userId: '4816950', orgId: '4808520' }

  it('lists nothing without a client session', async () => {
    const adapter = new BohriumHostAdapter({ session: () => undefined })
    expect(await adapter.listModels(BOHRIUM_PROVIDER_ID)).toEqual([])
    expect(adapter.providerInfo(BOHRIUM_PROVIDER_ID)).toEqual({ id: BOHRIUM_PROVIDER_ID, name: BOHRIUM_PROVIDER_NAME })
  })

  it('describes visible models with efforts, windows and the display multiplier', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(SAMPLE_MODELS)))
    const adapter = new BohriumHostAdapter({ session: () => session })
    const models = await adapter.listModels(BOHRIUM_PROVIDER_ID)
    expect(models.map(model => model.id)).toEqual(['dsflash-high', 'kimi-k3'])
    expect(models[0]).toMatchObject({
      provider: BOHRIUM_PROVIDER_ID,
      name: 'DeepSeek V4.1 Flash 1214 · x0.11',
      inputModalities: ['text'],
    })
    const resolved = await adapter.resolveModel(BOHRIUM_PROVIDER_ID, 'dsflash-high')
    expect(resolved.context?.contextWindow).toBe(1_000_000)
    expect(resolved.defaultMaxTokens).toBe(384_000)
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'high', 'max'])
    expect(resolved.reasoning?.defaultEffort).toBe('high')
  })

  it('streams a real reply from the host bridge and files usage under bohrium', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(SAMPLE_MODELS)))
    const usage = new UsageRecorder()
    const calls: any[] = []
    const bridge = {
      discover: async () => ({ hostBase: 'http://127.0.0.1:1', hostToken: 'h', gatewayBase: 'http://127.0.0.1:2', gatewayToken: 'g', storeId: 'store' }),
      run: async function* (input: any) { calls.push(input); yield { type: 'text', delta: '你好呀' }; yield { type: 'usage', usage: { inputTokens: 300, outputTokens: 12, reasoningTokens: 5, cachedTokens: 100 } }; yield { type: 'finish', model: 'dsflash-high' } },
    }
    const adapter = new BohriumHostAdapter({ session: () => session, usage, bridge })
    const chunks: any[] = []
    for await (const chunk of adapter.stream({
      provider: BOHRIUM_PROVIDER_ID,
      model: 'dsflash-high',
      messages: [
        { role: 'system', content: [{ type: 'text', text: '你是一个助手' }] },
        { role: 'user', content: [{ type: 'text', text: '你好' }] },
      ],
    } as never)) chunks.push(chunk)
    expect(chunks.map(chunk => chunk.type)).toEqual(['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
    const text = chunks.find(chunk => chunk.type === 'text-delta')
    expect(text?.type === 'text-delta' && text.text).toBe('你好呀')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    const usageChunk = chunks.find(chunk => chunk.type === 'usage')
    expect(usageChunk?.type === 'usage' && usageChunk.usage).toMatchObject({
      inputTokens: 200, outputTokens: 12, cacheReadTokens: 100, reasoningTokens: 5,
    })
    expect(calls[0].modelOptionId).toBe('scix/dsflash-high')
    expect(calls[0].text).toContain('[系统指令]')
    expect(calls[0].text).toContain('[用户]')
    const recorded = usage.summary().entries
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ channel: 'bohrium', model: 'dsflash-high', account: '4816950', ok: true })
  })

  it('reports auth when the desktop client is not running', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(SAMPLE_MODELS)))
    const adapter = new BohriumHostAdapter({
      session: () => session,
      bridge: { discover: async () => undefined, run: async function* () { throw new Error('unreachable') } },
    })
    await expect((async () => {
      for await (const _ of adapter.stream({
        provider: BOHRIUM_PROVIDER_ID,
        model: 'dsflash-high',
        messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
      } as never)) { /* drain */ }
    })()).rejects.toThrow(/没有找到本机正在运行的玻尔/)
  })

  it('refuses without a token instead of sending an anonymous request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new BohriumHostAdapter({ session: () => undefined })
    const iterate = async () => {
      for await (const _chunk of adapter.stream({
        provider: BOHRIUM_PROVIDER_ID, model: 'dsflash-high', messages: [],
      } as never)) { /* nothing */ }
    }
    await expect(iterate()).rejects.toThrow(/登录/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('the login channel wiring', () => {
  it('treats Bohrium as a local-session channel, never a pack login page', () => {
    expect(loginKindOf('bohrium')).toBe('local')
    expect(canStartLoginInPlace('bohrium')).toBe(true)
  })

  it('parses a cached token count from an OpenAI usage frame', () => {
    expect(parseUsage({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 } }))
      .toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 2, cachedTokens: 3 })
  })
})
