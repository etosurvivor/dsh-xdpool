import type { ReactNode } from 'react'

export function ChannelDetailHeader({ name, org, state, tone, icon, actions }: {
  name: string
  org: string
  state: string
  tone?: 'ok' | 'warn' | 'err' | undefined
  icon?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header className="mhead">
      <div className="mhead-title">
        {icon}
        <h2 className="mhead-name" style={{ margin: 0 }}>{name}</h2>
        <span className="mhead-org">{org}</span>
        <span className="pill" data-tone={tone}>{state}</span>
      </div>
      {actions == null ? null : <div className="mhead-actions">{actions}</div>}
    </header>
  )
}

export function ChannelDetailStats({ stats }: {
  stats: readonly { label: string; value: ReactNode; unit?: string }[]
}) {
  return (
    <div className="kpis" style={{ gridTemplateColumns: `repeat(${stats.length},minmax(0,1fr))` }}>
      {stats.map(({ label, value, unit }) => (
        <div className="kpi" key={label}>
          <span className="kpi-k">{label}</span>
          <span className="kpi-v num">
            {value}
            {unit === undefined ? null : <span className="kpi-u">{unit}</span>}
          </span>
        </div>
      ))}
    </div>
  )
}
