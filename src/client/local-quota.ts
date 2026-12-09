import { REGISTERED_CHANNELS } from '../channel-roster.ts'
import type { PoolWebStatus } from '../status-paths.ts'
import { MIN_DECODE_MS, type UsageSummary } from '../stats.ts'
import type { MagpieUsage, MagpieUsageBucket, MagpieUsageModelRow, MagpieUsageProviderRow } from '../backend/protocol.ts'
import {
  accountsFrom, balanceAmount, balancePackages, balancesFrom, callPack, providerStatusesFrom, readTraeCheckin,
} from './channel-rpc.ts'
import type { RawAccountEntry, RawQuotaEntry, RawQuotaWindow } from './quota-aggregate.ts'
import { fetchOwnWallet, readDoubaoAccounts, readDoubaoBalance, readMarvisQuotas } from './ChannelPoolSection.tsx'

export interface LocalQuotaData {
  accounts: RawAccountEntry[]
  quotas: RawQuotaEntry[]
}

export const BEIJING_DAY_OFFSET_MS = 8 * 3_600_000
const dayMs = 86_400_000

function isoTime(ms: number | undefined): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0
    ? new Date(ms).toISOString() : null
}

export function workBuddyQuotas(statuses: readonly (PoolWebStatus | undefined)[]): LocalQuotaData {
  const accounts: RawAccountEntry[] = []
  const quotas: RawQuotaEntry[] = []
  statuses.forEach((status, i) => {
    const provider = i === 0 ? 'buddy' : 'workbuddy'
    const name = i === 0 ? 'WorkBuddy 国内版' : 'WorkBuddy 国际版'
    for (const row of status?.accounts ?? []) {
      accounts.push({ provider, id: row.id, label: row.label, kind: 'account', enabled: !row.disabled })
      if (row.credits === undefined && row.creditsError === undefined) continue
      const windows: RawQuotaWindow[] = (row.credits?.packages ?? []).map(pkg => {
        const reset = isoTime(pkg.monthly === true ? pkg.cycleRefreshMs : pkg.expiresAtMs)
        return {
          name: pkg.packageName, amountFormat: 'absolute', remaining: pkg.remain ?? null, limit: pkg.size ?? null,
          used: pkg.size !== undefined && pkg.remain !== undefined ? Math.max(0, pkg.size - pkg.remain) : null,
          unit: 'credits', resetsAt: reset, display: '',
        }
      })
      quotas.push({
        provider, accountId: row.id, name, kind: 'account', alias: row.label, windows,
        ...(row.credits?.total === undefined ? {} : { balance: `${row.credits.total} 积分` }),
        ...(row.creditsError === undefined ? {} : { error: row.creditsError }),
      })
    }
  })
  return { accounts, quotas }
}

export async function loadLocalChannelQuotas(force: boolean): Promise<LocalQuotaData> {
  const channels = REGISTERED_CHANNELS.filter(channel => channel.id !== 'buddy' && channel.id !== 'workbuddy'
    && channel.ownedByPool !== true)
  const status = await callPack('provider.status', { providers: channels.map(channel => channel.id) })
  if (!status.ok) throw new Error(status.error?.message ?? '暂时无法读取渠道账号')
  const connected = providerStatusesFrom(status)
  const rows = await Promise.all(channels.filter(channel => (connected.get(channel.id)?.accountsTotal ?? 0) > 0)
    .map(async channel => {
      const [accountReply, balanceReply, channelBalance, checkin] = await Promise.all([
        callPack('account.list', { provider: channel.id }).catch(() => undefined),
        channel.credits === undefined ? Promise.resolve(undefined)
          : callPack('credits.balances', { provider: channel.id, ...(force ? { force } : {}) }).catch(() => undefined),
        fetchOwnWallet(channel.id),
        channel.id === 'trae' ? readTraeCheckin() : undefined,
      ])
      const accounts = accountReply?.ok === true ? accountsFrom(accountReply) : []
      const balances = balanceReply?.ok === true ? balancesFrom(balanceReply) : []
      const unit = channel.credits?.unit ?? 'credits'
      return {
        accounts: accounts.map(account => {
          const checkedIn = checkin?.statuses.find(status => status.accountId === account.id)?.todayCheckedIn
          return {
            provider: channel.id, id: account.id, label: account.nickname ?? account.id,
            kind: 'account', enabled: account.enabled !== false,
            ...(account.platformAccountId === undefined ? {} : { user: account.platformAccountId }),
            ...(account.phone === undefined ? {} : { phone: account.phone }),
            ...(checkin === undefined ? {} : {
              checkin: { date: checkin.date, ...(checkedIn === undefined ? {} : { checkedIn }) },
            }),
          }
        }),
        quotas: accounts.flatMap(account => {
          const row = balances.find(balance => balance.accountId === account.id)
          const accountBalance = accounts.length === 1 ? channelBalance : undefined
          if (row === undefined && accountBalance === undefined && balanceReply?.ok !== false) return []
          const balance = accountBalance ?? balanceAmount(row?.balance)
          const label = account.nickname ?? account.id
          const windows: RawQuotaWindow[] = balancePackages(row?.balance).map(pkg => {
            const percent = pkg.unit === '%' || pkg.unit === 'percent' || pkg.unit === 'quota'
            const remaining = percent && pkg.total !== undefined && pkg.remaining !== undefined
              ? pkg.total * pkg.remaining / 100 : pkg.remaining
            return {
              name: pkg.name, amountFormat: 'absolute',
              used: pkg.total !== undefined && remaining !== undefined ? Math.max(0, pkg.total - remaining) : null,
              limit: pkg.total ?? null, remaining: remaining ?? null, unit: pkg.unit ?? unit,
              resetsAt: isoTime(pkg.expiresAt), display: '',
            }
          })
          const error = accountBalance === undefined ? row?.error ?? balanceReply?.error?.message : undefined
          return [{
            provider: channel.id, accountId: account.id, name: channel.name, kind: 'account', alias: label, windows,
            ...(balance === undefined ? {} : { balance: `${balance} ${unit}` }),
            ...(error === undefined ? {} : { error }),
          }]
        }),
      }
    }))
  const [marvis, doubaoAccounts, doubaoBalances] = await Promise.all([
    readMarvisQuotas(), readDoubaoAccounts(), readDoubaoBalance(),
  ])
  const accounts: RawAccountEntry[] = rows.flatMap(row => row.accounts)
  const quotas: RawQuotaEntry[] = rows.flatMap(row => row.quotas)
  for (const account of marvis) {
    const label = account.nickname ?? account.openid
    accounts.push({ provider: 'marvis', id: account.openid, label, kind: 'account', enabled: true })
    quotas.push({ provider: 'marvis', accountId: account.openid, name: '腾讯 Marvis', alias: label, kind: 'account',
      ...(account.error === undefined ? {} : { error: account.error }),
      windows: account.error !== undefined || account.total <= 0 ? [] : [{
        name: '每日额度', amountFormat: 'absolute', unit: 'token',
        used: account.used, remaining: account.available, limit: account.total,
        resetsAt: isoTime(account.resetAt), display: '',
      }],
    })
  }
  for (const account of doubaoAccounts) {
    accounts.push({ provider: 'doubao', id: account.id, label: account.nickname ?? account.id, kind: 'account', enabled: account.enabled !== false })
  }
  // The quota endpoint reports the current Doubao session only.
  const activeDoubao = doubaoAccounts.find(account => (account as { active?: boolean }).active === true)
    ?? (doubaoAccounts.length === 1 ? doubaoAccounts[0] : undefined)
  if (activeDoubao !== undefined && doubaoBalances[0] !== undefined) {
    const row = doubaoBalances[0]
    const windows: RawQuotaWindow[] = balancePackages(row.balance).map(pkg => ({
      name: pkg.name, amountFormat: 'absolute', unit: pkg.unit ?? 'other',
      remaining: pkg.remaining ?? null, limit: pkg.total ?? null,
      used: pkg.total !== undefined && pkg.remaining !== undefined ? Math.max(0, pkg.total - pkg.remaining) : null,
      resetsAt: isoTime(pkg.expiresAt), display: '',
    }))
    quotas.push({ provider: 'doubao', accountId: activeDoubao.id, name: '豆包', kind: 'account',
      alias: activeDoubao.nickname ?? activeDoubao.id, windows,
      ...(row.error === undefined ? {} : { error: row.error }),
    })
  }
  return { accounts, quotas }
}

function emptyUsage() {
  return { calls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 }
}

export function localUsage(summary: UsageSummary, period: 'today' | '7d' | '30d', now = Date.now()): MagpieUsage {
  const today = Math.floor((now + BEIJING_DAY_OFFSET_MS) / dayMs) * dayMs - BEIJING_DAY_OFFSET_MS
  const since = today - (period === 'today' ? 0 : period === '7d' ? 6 : 29) * dayMs
  const totals = emptyUsage()
  const models = new Map<string, MagpieUsageModelRow>()
  const providers = new Map<string, MagpieUsageProviderRow>()
  const series = new Map<string, MagpieUsageBucket>()
  let timed = 0
  let ttftMs = 0
  let decodeMs = 0
  let decodeOut = 0
  for (const call of summary.entries) {
    if (call.at < since || call.at > now) continue
    const providerId = call.channel === 'workbuddy' ? (call.region === 'global' ? 'workbuddy' : 'buddy') : call.channel
    const name = REGISTERED_CHANNELS.find(channel => channel.id === providerId)?.name ?? providerId
    const modelId = `${providerId}:${call.model}`
    const provider = providers.get(providerId) ?? { id: providerId, name, ...emptyUsage() }
    const model = models.get(modelId) ?? { id: modelId, model: call.model, provider: name, ...emptyUsage() }
    const label = new Date(call.at + BEIJING_DAY_OFFSET_MS).toISOString().slice(0, 10)
    const bucket = series.get(label) ?? { label, time: label, ...emptyUsage() }
    const cached = Math.min(call.usage?.cachedTokens ?? 0, call.usage?.inputTokens ?? 0)
    for (const row of [totals, model, provider, bucket]) {
      row.calls += 1
      row.errors += call.ok ? 0 : 1
      row.input += (call.usage?.inputTokens ?? 0) - cached
      row.output += call.usage?.outputTokens ?? 0
      row.cacheRead += cached
      row.reasoning += call.usage?.reasoningTokens ?? 0
    }
    models.set(modelId, model)
    providers.set(providerId, provider)
    series.set(label, bucket)
    if (call.ttftMs !== undefined) { timed += 1; ttftMs += call.ttftMs }
    if (call.ok && call.decodeMs !== undefined && call.decodeMs >= MIN_DECODE_MS && call.usage !== undefined) {
      decodeMs += call.decodeMs
      decodeOut += call.usage.outputTokens
    }
  }
  return {
    period, since: isoTime(since), currency: '',
    ...totals, timed, ttftMs, decodeMs, decodeOut,
    models: [...models.values()], providers: [...providers.values()],
    series: [...series.values()].sort((a, b) => a.label.localeCompare(b.label)),
  }
}
