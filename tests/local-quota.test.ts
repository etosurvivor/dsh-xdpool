import { expect, it, vi } from 'vitest'
import { checkinDate, installPackRpc } from '../src/client/channel-rpc.ts'
import { loadLocalChannelQuotas, localUsage } from '../src/client/local-quota.ts'
import { buildChannelHierarchy } from '../src/client/quota-aggregate.ts'
import { UsageRecorder } from '../src/stats.ts'

it('uses absolute TRAE balances and joins real daily status by account ID', async () => {
  const rpc = vi.fn(async (_target: string, _service: string, call: { method: string; payload: { provider?: string } }) => {
    switch (call.method) {
      case 'provider.status':
        return { ok: true, value: { statuses: { trae: { models: { total: 1 }, accounts: { total: 3 } } } } }
      case 'account.list':
        return { ok: true, value: { accounts: ['first', 'second', 'unreadable'].map(id => ({
          id, provider: 'trae', nickname: '相同昵称',
        })) } }
      case 'credits.balances':
        return { ok: true, value: { accounts: [
          { accountId: 'first', balance: { total: 100, packages: [{ name: '赠送积分', unit: 'credits', total: 1100, remaining: 100 }] } },
          { accountId: 'second', balance: { total: 166.54, packages: [{ name: '签到奖励', unit: 'credits', total: 200, remaining: 166.54 }] } },
        ] } }
      case 'credits.status':
        return { ok: true, value: { accounts: [
          { accountId: 'second', status: { todayCheckedIn: false } },
          { accountId: 'unreadable', status: null },
          { accountId: 'first', status: { todayCheckedIn: true } },
        ] } }
      default:
        throw new Error(`Unexpected RPC ${call.method}`)
    }
  })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
  installPackRpc({ connection: { rpc: { call: rpc } } })
  try {
    const snapshot = await loadLocalChannelQuotas(true)
    const trae = buildChannelHierarchy(snapshot).find(channel => channel.provider === 'trae')
    expect(trae?.credits?.total).toBe(1300)
    expect(trae?.credits?.used).toBeCloseTo(1033.46)
    expect(trae?.credits?.remaining).toBeCloseTo(266.54)
    expect(trae?.accounts.map(account => [account.accountId, account.credits?.remaining, account.checkin])).toEqual([
      ['first', 100, { date: checkinDate(), checkedIn: true }],
      ['second', 166.54, { date: checkinDate(), checkedIn: false }],
      ['unreadable', undefined, { date: checkinDate() }],
    ])
    expect(rpc.mock.calls.map(([, , call]) => call.method)).toContain('credits.status')
    expect(rpc.mock.calls.every(([, , call]) => !call.method.startsWith('credits.claim'))).toBe(true)
  } finally {
    installPackRpc(undefined)
    vi.unstubAllGlobals()
  }
})

it('attributes duplicate model names to each channel and counts cached input once', () => {
  const now = Date.parse('2026-12-09T10:00:00+08:00')
  const startOfDay = Date.parse('2026-12-09T00:00:00+08:00')
  const ledger = new UsageRecorder()
  const usage = { inputTokens: 100, cachedTokens: 80, outputTokens: 16, reasoningTokens: 4 }
  const call = { model: 'deepseek-v4.1-flash', turnId: 'turn-1', ok: true, usage }
  ledger.record({ ...call, channel: 'workbuddy', region: 'cn', at: startOfDay, decodeMs: 200 })
  ledger.record({ ...call, channel: 'workbuddy', region: 'global', at: now, decodeMs: 5 })
  ledger.record({ ...call, channel: 'trae', region: '', at: startOfDay - 1 })
  ledger.record({ ...call, channel: 'trae', region: '', at: now, ok: false })

  const summary = ledger.summary()
  const today = localUsage(summary, 'today', now)
  expect(today).toMatchObject({ calls: 3, errors: 1, input: 60, cacheRead: 240, output: 48, decodeMs: 200, decodeOut: 16 })
  expect(today.models?.map(row => row.id).sort()).toEqual([
    'buddy:deepseek-v4.1-flash', 'trae:deepseek-v4.1-flash', 'workbuddy:deepseek-v4.1-flash',
  ])
  expect(localUsage(summary, '7d', now).calls).toBe(4)
})
