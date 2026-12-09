import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const constantsAt = pack.indexOf('var AUTH_STATE_PATH = "/v2/plugin/auth/state"')
const constantsEnd = pack.indexOf('function credentialExpiresAtMs', constantsAt)
const oauthAt = pack.indexOf('function responseCode(body)', pack.indexOf('// vendor/channel-pack/src/buddy-oauth.ts'))
const oauthEnd = pack.indexOf('async function loopGetToken', oauthAt)
const fetchAuthState = new Function(`${pack.slice(constantsAt, constantsEnd)}\n${pack.slice(oauthAt, oauthEnd)}\nreturn fetchAuthState`)() as (
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
  product: { endpoint: string; platform: string; apiDomain: string; userAgent: string },
) => Promise<{ state: string; authUrl: string }>

const product = { endpoint: 'https://workbuddy.example', platform: 'ide', apiDomain: 'workbuddy.example', userAgent: 'Test' }
const address = { state: 'test-state', authUrl: 'https://workbuddy.example/login' }
const timeout = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')

describe('WorkBuddy authorization address', () => {
  it('retries a timeout with a fresh deadline and returns the next address', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(timeout())
      .mockResolvedValueOnce(Response.json({ data: address }))

    await expect(fetchAuthState(fetcher, undefined, product)).resolves.toEqual(address)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1]?.[0]).toBe(`${product.endpoint}/v2/plugin/auth/state?platform=ide`)
    expect(fetcher.mock.calls[0]?.[1]?.signal).not.toBe(fetcher.mock.calls[1]?.[1]?.signal)
  })

  it('stops after the second transport failure', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(timeout())

    await expect(fetchAuthState(fetcher, undefined, product)).rejects.toThrow('TimeoutError')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('returns a rejection from the server immediately', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ message: 'denied' }, { status: 403 }))

    await expect(fetchAuthState(fetcher, undefined, product)).rejects.toThrow('auth/state HTTP 403: denied')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('stops when the caller aborts the first request', async () => {
    const controller = new AbortController()
    const fetcher = vi.fn<typeof fetch>(async () => {
      controller.abort()
      throw controller.signal.reason
    })

    await expect(fetchAuthState(fetcher, controller.signal, product)).rejects.toThrow('AbortError')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
