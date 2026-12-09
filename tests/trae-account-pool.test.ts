import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { accountsFrom, creditStatusesFrom } from '../src/client/channel-rpc.ts'
import type { ChannelRpcEnvelope } from '../src/channels.ts'

const bundle = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

function section(first: string, next: string, from = 0): string {
  const start = bundle.indexOf(first, from)
  const end = bundle.indexOf(next, start + first.length)
  if (start < 0 || end < 0) throw new Error(`Missing bundled code: ${first}`)
  return bundle.slice(start, end)
}

describe('channel account identities', () => {
  it('keeps five TRAE rows even when three of them share a display name', () => {
    const accounts = ['A', 'B', 'C', 'C', 'C'].map((nickname, index) => ({
      id: `trae-${index}`, provider: 'trae', enabled: true, nickname,
    }))
    expect(accountsFrom({ ok: true, value: { accounts: [...accounts, accounts[4]] } })).toEqual(accounts)
  })

  const identity = new Function('TRAE', 'ZCODE', `
    ${section('var PHONE_RE = /^1[3-9]', 'var ZCODE_APP_VERSION_FALLBACK')}
    ${section('function accountDisplayIdentity', 'var PERMANENT_LOCK_PROVIDERS')}
    return accountDisplayIdentity
  `)({ id: 'trae' }, { id: 'zcode' }) as (account: { id: string; nickname: string }, provider: string, credential: object) => Record<string, string>

  it('keeps the complete UID and provider-supplied phone as separate display fields', () => {
    const account = { id: 'local-id', nickname: '178******59' }
    expect(identity(account, 'trae', { phone: account.nickname, uid: 'test-user-01' }))
      .toEqual({ nickname: 'test-user-01', platformAccountId: 'test-user-01', phone: '178******59' })
  })

  it('shows the full stored phone without returning secrets or reusing a masked label', () => {
    const account = { id: 'local-id', nickname: '178******59' }
    expect(identity(account, 'lobsterai', { nickname: '17800000059', access_token: 'test-secret' }))
      .toEqual({ nickname: '17800000059', phone: '17800000059' })
    expect(identity(account, 'trae', { phone: account.nickname, mobile: '17800000059' }))
      .toEqual({ nickname: '17800000059', phone: '17800000059' })
    expect(identity(account, 'zcode', { phone: account.nickname, user_id: '17800000059@example' }))
      .toEqual({ nickname: '17800000059', phone: '17800000059', platformAccountId: '17800000059@example' })
    expect(accountsFrom({ ok: true, value: { accounts: [{ ...account, provider: 'trae', phone: '178******59', platformAccountId: 'uid-1' }] } }))
      .toEqual([{ ...account, provider: 'trae', phone: '178******59', platformAccountId: 'uid-1' }])
  })
})

it('returns real TRAE check-in states keyed by account, preserving an unreadable status', async () => {
  const accounts = ['yes', 'no', 'unknown'].map(id => ({ id, nickname: 'same', credentialRef: id }))
  const listAccounts = vi.fn(async () => accounts)
  const fetchTraeCheckinStatus = vi.fn(async ({ id }: { id: string }) => id === 'unknown' ? null : { todayCheckedIn: id === 'yes' })
  const ctx = { credentials: { resolve: async (id: string) => ({ value: JSON.stringify({ id }) }) } }
  const authStateAt = bundle.indexOf('case "credits.status"')
  const read = new Function('TRAE', 'pool', 'ctx', 'credentialRef13', 'fetchTraeCheckinStatus', `
    ${section('async function collectCreditsStatus', 'async function collectClaimResults')}
    return async (req) => {
      ${section('if (req.provider === TRAE.id)', 'if (req.provider === CLINE.id)', authStateAt)}
    }
  `)({ id: 'trae' }, { listAccounts }, ctx, (id: string) => id, fetchTraeCheckinStatus) as (
    req: { provider: string },
  ) => Promise<ChannelRpcEnvelope>

  const states = creditStatusesFrom(await read({ provider: 'trae' }))
  expect(fetchTraeCheckinStatus).toHaveBeenCalledTimes(3)
  expect(states).toEqual([
    { accountId: 'yes', nickname: 'same', todayCheckedIn: true },
    { accountId: 'no', nickname: 'same', todayCheckedIn: false },
    { accountId: 'unknown', nickname: 'same' },
  ])
})
