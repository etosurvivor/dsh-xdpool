import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const adapterStart = pack.indexOf('var TraeAdapter = class')
function section(start: string, end: string, from = 0): string {
  const first = pack.indexOf(start, from)
  const last = pack.indexOf(end, first + start.length)
  if (first < 0 || last < 0) throw new Error(`Missing TRAE implementation: ${start}`)
  return pack.slice(first, last)
}

const traeSOLOHeaders = new Function('deps', `
  const { deriveRotatingMachineId, createHash3 } = deps;
  ${section('function seededStream(', 'function seededDigits(')}
  ${section('function seededDigits(', 'function uuidV4(')}
  ${section('function deriveDeviceId15(', 'function deriveMarketUserId(')}
  ${section('function traeSOLOHeaders(', 'function traeCheckinHeaders(')}
  return traeSOLOHeaders;
`)({ deriveRotatingMachineId: (id: string) => id, createHash3: createHash }) as (
  credential: Record<string, string>,
  product: Record<string, string>,
  stream: boolean,
  generation?: number,
) => Record<string, string>

const product = {
  userAgent: 'Trae/0.1.52',
  appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  ideVersion: '0.1.52',
  ideVersionCode: '20260811',
  osVersion: 'macOS 15.7.4',
  deviceBrand: 'Apple',
}

/** A credential captured from the desktop client: hex device_id, decimal uid. */
function credential(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    access_token: 'fixture-token',
    uid: '1747599608536058',
    machine_id: '14caa3b38f79ca1901c69ea08964bfbe',
    // 32-char hex, the shape that upstream answers with SSE 4011.
    device_id: 'c02e995f209549d7b4d981cf285eae42',
    ...overrides,
  }
}

it('sends a client-shaped decimal X-Device-Id instead of the stored hex id', () => {
  const headers = traeSOLOHeaders(credential(), product, true)
  const deviceId = headers['X-Device-Id']
  expect(deviceId).toMatch(/^\d{15,16}$/u)
  // The stored hex value is what upstream fingerprints as non-client traffic.
  expect(deviceId).not.toBe('c02e995f209549d7b4d981cf285eae42')
})

it('derives the device id from the user id, so it is stable per account', () => {
  const first = traeSOLOHeaders(credential(), product, true)['X-Device-Id']
  const second = traeSOLOHeaders(credential(), product, true)['X-Device-Id']
  expect(first).toBe(second)
  // A different account yields a different id, as the client's does.
  const other = traeSOLOHeaders(credential({ uid: '76341935871659' }), product, true)['X-Device-Id']
  expect(other).not.toBe(first)
  expect(other).toMatch(/^\d{15,16}$/u)
})

it('ignores a stored hex device_id even when the user id is absent', () => {
  const headers = traeSOLOHeaders(credential({ uid: '' }), product, true)
  // Never replay the rejected shape; an empty header is better than a fingerprinted one.
  expect(headers['X-Device-Id']).toBeUndefined()
})

it('keeps a stored decimal device_id when there is no user id to derive from', () => {
  const headers = traeSOLOHeaders(credential({ uid: '', device_id: '2763529818735452' }), product, true)
  expect(headers['X-Device-Id']).toBe('2763529818735452')
})
