import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BOHRIUM_PROVIDER_ID,
  BOHRIUM_PROVIDER_NAME,
  type BohriumCredential,
} from '../src/bohrium-protocol.ts'
import {
  bohriumAgentOptions,
  bohriumModelSlug,
  bohriumOpenApiCatalog,
  bohriumOpenApiWallet,
  streamBohriumOpenApi,
  type BohriumAgentOption,
} from '../src/bohrium-openapi.ts'
import { BohriumHostAdapter } from '../src/bohrium-host-adapter.ts'
import {
  isBohriumAccessKey,
  readBohriumCredentials,
  saveBohriumCredential,
  removeBohriumCredential,
  bohriumAccountId,
} from '../src/bohrium-store.ts'
import { UsageRecorder } from '../src/stats.ts'
import { loginKindOf, canStartLoginInPlace } from '../src/client/login-routes.ts'

/** One agent-options answer close to what the live OpenAPI returns. */
const OPTIONS = {
  entity: {
    id: 'crayfish',
    modelSelectionOptions: [
      { optionId: '1', displayName: 'dsv4pro', description: 'deepseek-V4-pro' },
      { optionId: '2', displayName: 'dsv4flash', description: 'deepseek-V4-flash' },
    ],
  },
}

const CONTEXT_MODELS = {
  models: [
    { id: 'custom/deepseek-v4-pro', contextWindow: 1_000_000 },
    { id: 'custom/deepseek-v4-flash', contextWindow: 1_000_000 },
  ],
}

const SHRIMP_MODELS = {
  models: [
    { id: 'custom/deepseek-v4-pro', imageInput: { supported: false } },
    { id: 'custom/deepseek-v4-flash', imageInput: { supported: true } },
  ],
}

/** A response body fed frame by frame. */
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

/** Route the vendor's reads and the chat run to canned answers. */
function stubOpenApi(options: { frames?: readonly string[] } = {}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url.includes('/chat/entities/agent/')) return Response.json(OPTIONS)
    if (url.includes('/shrimp/context/models')) return Response.json(CONTEXT_MODELS)
    if (url.endsWith('/shrimp/models')) return Response.json(SHRIMP_MODELS)
    if (url.endsWith('/coding-plan/overview')) {
      return Response.json({ code: 0, data: { balances: { photon: 13_875 } } })
    }
    if (url.endsWith('/shrimp/auth/me')) {
      return Response.json({ id: '4816950', username: 'a7y62k1v', displayName: 'bohr03c628' })
    }
    if (url.endsWith('/shrimp/chat')) return Response.json({ workflowId: 'wf-1', sessionId: 's-1' })
    if (url.includes('/shrimp/chat/stream')) {
      return sseResponse(options.frames ?? [
        'event: text-delta\ndata: {"delta":"你"}\n\n',
        'event: reasoning-delta\ndata: {"delta":"先想"}\n\n',
        'event: span-end\ndata: {"inputTokens":308,"outputTokens":25,"cacheReadTokens":100}\n\n',
        'event: done\ndata: {"textAnswer":{"text":"你好"}}\n\n',
      ])
    }
    return Response.json({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const KEY = 'e05502bf846d40e3bbdee95bd0dc40f9'

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env['DSH_HOME']
})

describe('the AccessKey store', () => {
  it('keeps a list of keys, one account each, and never exposes the key', async () => {
    const home = mkdtempSync(join(tmpdir(), 'bohrium-store-'))
    process.env['DSH_HOME'] = home
    try {
      expect(await readBohriumCredentials()).toEqual([])
      await saveBohriumCredential({ accessKey: KEY, nickname: 'bohr03c628', userId: '4816950' })
      await saveBohriumCredential({ accessKey: 'a'.repeat(32), nickname: 'second' })
      const all = await readBohriumCredentials()
      expect(all.map(entry => entry.nickname)).toEqual(['bohr03c628', 'second'])
      // The row id is a short digest, not the key itself.
      expect(bohriumAccountId(KEY)).toBe('bohrium:e05502')
      expect(bohriumAccountId(KEY)).not.toContain(KEY)
      await removeBohriumCredential(KEY)
      expect((await readBohriumCredentials()).map(entry => entry.nickname)).toEqual(['second'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('accepts only a 32-character lowercase hex key', () => {
    expect(isBohriumAccessKey(KEY)).toBe(true)
    expect(isBohriumAccessKey('  ' + KEY + '  ')).toBe(true)
    expect(isBohriumAccessKey('not-a-key')).toBe(false)
    expect(isBohriumAccessKey('E05502BF846D40E3BBDEE95BD0DC40F9')).toBe(false)
    expect(isBohriumAccessKey('')).toBe(false)
  })
})

describe('the official OpenAPI client', () => {
  it('reads the agent options that name the DeepSeek models', async () => {
    stubOpenApi()
    const options = await bohriumAgentOptions(KEY, 'crayfish', new AbortController().signal)
    expect(options.map(option => [option.optionId, option.description])).toEqual([
      ['1', 'deepseek-V4-pro'],
      ['2', 'deepseek-V4-flash'],
    ])
  })

  it('slugs an option into the picker id the chat body does not use', () => {
    const option: BohriumAgentOption = { optionId: '2', displayName: 'dsv4flash', description: 'deepseek-V4-flash' }
    expect(bohriumModelSlug(option)).toBe('deepseek-v4-flash')
  })

  it('carries the vendor context window and image support, never a guess', async () => {
    stubOpenApi()
    const catalog = await bohriumOpenApiCatalog(KEY, new AbortController().signal)
    expect(catalog.error).toBeUndefined()
    expect(catalog.models).toHaveLength(2)
    const flash = catalog.models.find(model => model.id === 'deepseek-v4-flash')
    expect(flash).toMatchObject({
      name: 'deepseek-V4-flash',
      contextWindow: 1_000_000,
      input: ['text', 'image'],
      optionId: '2',
    })
    const pro = catalog.models.find(model => model.id === 'deepseek-v4-pro')
    expect(pro).toMatchObject({ contextWindow: 1_000_000, input: ['text'], optionId: '1' })
  })

  it('reports the photon balance from the overview', async () => {
    stubOpenApi()
    const wallet = await bohriumOpenApiWallet(KEY, new AbortController().signal)
    expect(wallet).toEqual({ total: 13_875 })
  })

  it('turns a rejected key into an error with the status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'AccessKey is required' }), { status: 401 })))
    const catalog = await bohriumOpenApiCatalog(KEY, new AbortController().signal)
    expect(catalog.models).toEqual([])
    expect(catalog.status).toBe(401)
  })

  it('streams text, reasoning, usage and finish through the run stream', async () => {
    const fetchMock = stubOpenApi()
    const events = []
    for await (const event of streamBohriumOpenApi({
      accessKey: KEY,
      modelOptionId: '2',
      text: '你好',
      signal: new AbortController().signal,
    })) events.push(event)
    expect(events.filter(event => event.type === 'text')).toEqual([{ type: 'text', delta: '你' }])
    expect(events.filter(event => event.type === 'reasoning')).toEqual([{ type: 'reasoning', delta: '先想' }])
    expect(events.find(event => event.type === 'usage')).toEqual({
      type: 'usage', usage: { inputTokens: 308, outputTokens: 25, cachedTokens: 100 },
    })
    expect(events.at(-1)).toEqual({ type: 'finish', text: '你好' })
    const chatCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/shrimp/chat'))
    expect(chatCall).toBeDefined()
    const body = JSON.parse((chatCall as unknown as [string, RequestInit])[1].body as string)
    expect(body).toMatchObject({
      modelSelectionOptionId: '2',
      sessionId: 'new',
      target: { agentId: 'crayfish', kind: 'agent' },
    })
    expect(body['fileAttachments']).toBeUndefined()
  })

  it('follows a lobster stream descriptor when the run answers with one', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/shrimp/chat')) return Response.json({ workflowId: 'wf-2' })
      if (url.includes('/shrimp/chat/stream')) {
        return Response.json({ streamUrl: 'https://lobster.example/events', streamCapability: 'cap' })
      }
      if (url.startsWith('https://lobster.example')) {
        return sseResponse([
          'event: text-delta\ndata: {"delta":"红色"}\n\n',
          'event: done\ndata: {}\n\n',
        ])
      }
      return Response.json({})
    })
    vi.stubGlobal('fetch', fetchMock)
    const events = []
    for await (const event of streamBohriumOpenApi({
      accessKey: KEY, modelOptionId: '1', text: '看图', signal: new AbortController().signal,
    })) events.push(event)
    expect(events.filter(event => event.type === 'text')).toEqual([{ type: 'text', delta: '红色' }])
    const lobsterCall = fetchMock.mock.calls.find(call => String(call[0]).startsWith('https://lobster.example'))
    expect((lobsterCall as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: 'Bearer cap' })
  })

  it('uploads an image into the session workspace and names it in the chat body', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/sandbox-upload/token')) {
        return Response.json({
          token: 'upload-token',
          host: 'https://storage.example',
          uploadPrefix: 'bucket/session/upload/',
        })
      }
      if (url.startsWith('https://storage.example/api/upload/binary')) {
        return Response.json({ code: 0, data: {} })
      }
      if (url.endsWith('/shrimp/chat')) return Response.json({ workflowId: 'wf-3' })
      if (url.includes('/shrimp/chat/stream')) {
        return sseResponse([
          'event: text-delta\ndata: {"delta":"红色"}\n\n',
          'event: done\ndata: {}\n\n',
        ])
      }
      return Response.json({})
    })
    vi.stubGlobal('fetch', fetchMock)
    const events = []
    for await (const event of streamBohriumOpenApi({
      accessKey: KEY,
      modelOptionId: '2',
      text: '看图',
      signal: new AbortController().signal,
      images: [{ filename: 'red.png', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }],
    })) events.push(event)
    const chatCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/shrimp/chat'))
    const body = JSON.parse((chatCall as unknown as [string, RequestInit])[1].body as string)
    expect(body['fileAttachments']).toEqual([{
      filename: 'red.png', id: 'sandbox:upload/red.png', kind: 'sandbox', path: 'upload/red.png',
    }])
    expect(body['artifactIds']).toEqual(['sandbox:upload/red.png'])
    expect(body['sessionId']).not.toBe('new')
    const uploadCall = fetchMock.mock.calls.find(call => String(call[0]).startsWith('https://storage.example'))
    expect((uploadCall as unknown as [string, RequestInit])[1].headers).toMatchObject({
      Authorization: 'Bearer upload-token',
    })
    expect(String((uploadCall as unknown as [string, RequestInit])[1].headers)).not.toContain('X-Storage-Param: undefined')
  })
})

describe('the host adapter', () => {
  const credential: BohriumCredential = { accessKey: KEY, nickname: 'bohr03c628', userId: '4816950' }

  it('lists nothing without a key', async () => {
    const adapter = new BohriumHostAdapter({ credential: async () => undefined })
    expect(await adapter.listModels(BOHRIUM_PROVIDER_ID)).toEqual([])
    expect(adapter.providerInfo(BOHRIUM_PROVIDER_ID)).toEqual({ id: BOHRIUM_PROVIDER_ID, name: BOHRIUM_PROVIDER_NAME })
  })

  it('describes the DeepSeek models with the vendor window and image support', async () => {
    stubOpenApi()
    const adapter = new BohriumHostAdapter({ credential: async () => credential })
    const models = await adapter.listModels(BOHRIUM_PROVIDER_ID)
    expect(models.map(model => model.id)).toEqual(['deepseek-v4-pro', 'deepseek-v4-flash'])
    const flash = models.find(model => model.id === 'deepseek-v4-flash')
    expect(flash).toMatchObject({ name: 'deepseek-V4-flash', inputModalities: ['text', 'image'] })
    const resolved = await adapter.resolveModel(BOHRIUM_PROVIDER_ID, 'deepseek-v4-flash')
    expect(resolved.context?.contextWindow).toBe(1_000_000)
  })

  it('streams a reply through the OpenAPI and files usage under bohrium', async () => {
    stubOpenApi()
    const usage = new UsageRecorder()
    const calls: unknown[] = []
    const adapter = new BohriumHostAdapter({
      credential: async () => credential,
      usage,
      stream: async function* (input) {
        calls.push(input)
        yield { type: 'text', delta: '你好呀' }
        yield { type: 'usage', usage: { inputTokens: 300, outputTokens: 12, cachedTokens: 100 } }
        yield { type: 'finish', text: '你好呀' }
      },
    })
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: BOHRIUM_PROVIDER_ID,
      model: 'deepseek-v4-flash',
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
      inputTokens: 200, outputTokens: 12, cacheReadTokens: 100,
    })
    const call = calls[0] as { modelOptionId: string; text: string; accessKey: string }
    expect(call.modelOptionId).toBe('2')
    expect(call.accessKey).toBe(KEY)
    expect(call.text).toContain('[系统指令]')
    expect(call.text).toContain('[用户]')
    const recorded = usage.summary().entries
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ channel: 'bohrium', model: 'deepseek-v4-flash', account: '4816950', ok: true })
  })

  it('refuses an image on a text-only model', async () => {
    stubOpenApi()
    const adapter = new BohriumHostAdapter({
      credential: async () => credential,
      stream: async function* () { yield { type: 'finish', text: '' } },
    })
    await adapter.listModels(BOHRIUM_PROVIDER_ID)
    const iterate = async () => {
      for await (const _chunk of adapter.stream({
        provider: BOHRIUM_PROVIDER_ID,
        model: 'deepseek-v4-pro',
        messages: [{
          role: 'user',
          content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { attachmentId: 'a1' } }],
        }],
      } as never)) { /* drain */ }
    }
    await expect(iterate()).rejects.toThrow(/只接受文本/)
  })

  it('passes image bytes to the run stream when the model accepts them', async () => {
    stubOpenApi()
    const calls: { images?: readonly unknown[] }[] = []
    const adapter = new BohriumHostAdapter({
      credential: async () => credential,
      attachments: () => ({
        readImage: async () => ({ data: new Uint8Array([1, 2, 3]), ref: { mediaType: 'image/png', name: 'red.png' } }),
      }),
      stream: async function* (input) {
        calls.push(input)
        yield { type: 'text', delta: '红色' }
        yield { type: 'finish', text: '红色' }
      },
    })
    await adapter.listModels(BOHRIUM_PROVIDER_ID)
    for await (const _chunk of adapter.stream({
      provider: BOHRIUM_PROVIDER_ID,
      model: 'deepseek-v4-flash',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { attachmentId: 'a1' } }],
      }],
    } as never)) { /* drain */ }
    expect(calls[0]?.images).toEqual([{ filename: 'red.png', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }])
  })

  it('refuses without a key instead of sending an anonymous request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const adapter = new BohriumHostAdapter({ credential: async () => undefined })
    const iterate = async () => {
      for await (const _chunk of adapter.stream({
        provider: BOHRIUM_PROVIDER_ID, model: 'deepseek-v4-flash', messages: [],
      } as never)) { /* nothing */ }
    }
    await expect(iterate()).rejects.toThrow(/AccessKey/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('the login channel wiring', () => {
  it('treats Bohrium as a paste channel, not a desktop-client session', () => {
    expect(loginKindOf('bohrium')).toBe('paste')
    expect(canStartLoginInPlace('bohrium')).toBe(true)
  })
})
