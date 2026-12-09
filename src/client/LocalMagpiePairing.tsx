import { useEffect, useState } from 'react'
import { POOL_MAGPIE_PAIR_START_PATH, POOL_MAGPIE_PAIR_STATUS_PATH } from '../status-paths.ts'

export function LocalMagpiePairing() {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>()
  const [challenge, setChallenge] = useState<{ requestId: string; code: string } | undefined>()

  useEffect(() => {
    if (challenge === undefined) return undefined
    let cancelled = false
    let reading = false
    const timer = window.setInterval(async () => {
      if (reading) return
      reading = true
      try {
        const response = await fetch(`${POOL_MAGPIE_PAIR_STATUS_PATH}?requestId=${encodeURIComponent(challenge.requestId)}`,
          { cache: 'no-store', signal: AbortSignal.timeout(8_000) })
        const body = await response.json() as { ok?: boolean; paired?: boolean; status?: string; error?: { message?: string } }
        if (cancelled || body.status === 'pending') return
        setChallenge(undefined)
        setNotice(body.paired === true ? '配对成功，可切换到 Magpie 模式。'
          : body.error?.message ?? (body.status === 'expired' ? '配对码已过期。' : '配对未完成。'))
      } catch {
        if (!cancelled) setNotice('暂时无法读取配对状态。')
      } finally { reading = false }
    }, 2_500)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [challenge])

  const start = async () => {
    setBusy(true)
    setNotice(undefined)
    try {
      const response = await fetch(POOL_MAGPIE_PAIR_START_PATH, { method: 'POST', signal: AbortSignal.timeout(12_000) })
      const body = await response.json() as { ok?: boolean; requestId?: string; code?: string; error?: { message?: string } }
      if (body.ok !== true || !body.requestId || !body.code) throw new Error(body.error?.message ?? '无法发起配对。')
      setChallenge({ requestId: body.requestId, code: body.code })
    } catch (error) { setNotice(error instanceof Error ? error.message : '无法连接 Magpie Bridge。') }
    finally { setBusy(false) }
  }

  return (
    <div className="mp-pairing-status">
      {challenge === undefined
        ? <button className="btn" type="button" disabled={busy} onClick={() => { void start() }}>配对 Magpie</button>
        : <span>在 Magpie Bridge 输入 <strong>{challenge.code}</strong></span>}
      {notice === undefined ? null : <span role="status">{notice}</span>}
    </div>
  )
}
