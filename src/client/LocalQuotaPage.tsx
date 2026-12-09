import { useMemo, type ReactNode } from 'react'
import type { PoolWebStatus } from '../status-paths.ts'
import type { UsageSummary } from '../stats.ts'
import { QuotaCenter } from './QuotaCenter.tsx'
import { workBuddyQuotas } from './local-quota.ts'
import { useQuotaCenter } from './useQuotaCenter.ts'

export function LocalQuotaPage({ cn, global, usage, modeControl, refreshPool }: {
  cn: PoolWebStatus | undefined
  global: PoolWebStatus | undefined
  usage: UsageSummary | undefined
  modeControl?: ReactNode
  refreshPool: () => Promise<unknown>
}) {
  const pool = useMemo(() => workBuddyQuotas([cn, global]), [cn, global])
  const center = useQuotaCenter({ enabled: true, pollIntervalMs: 0, local: { pool, usage } })
  return (
    <main className="main" aria-label="额度中心">
      <header className="mhead">
        <div className="mhead-title"><h2 className="mhead-name">额度中心</h2></div>
        <button className="btn" type="button" disabled={center.loadingQuotas}
          onClick={() => { void Promise.all([refreshPool(), center.refreshAll(true)]) }}>
          {center.loadingQuotas ? '刷新中…' : '刷新额度'}
        </button>
      </header>
      <div className="mbody">
        {modeControl}
        <QuotaCenter variant="fullscreen" source="local" center={center} privacyRevealed />
      </div>
    </main>
  )
}
