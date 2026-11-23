import { useEffect, useState, type ReactElement } from 'react'
import { POOL_UPDATE_CHECK_PATH } from '../status-paths.ts'
import type { UpdateStatus } from '../update-check.ts'
export type { UpdateStatus } from '../update-check.ts'

export function UpdatePanel({ clientVersion, onStatus }: {
  clientVersion: string
  onStatus?: ((status: UpdateStatus) => void) | undefined
  t?: ((key: never) => string) | undefined
}): ReactElement {
  const [status, setStatus] = useState<UpdateStatus>()
  const [refresh, setRefresh] = useState(0)
  const [pending, setPending] = useState(true)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setPending(true)
    setFailed(false)
    void fetch(POOL_UPDATE_CHECK_PATH, {
      method: refresh === 0 ? 'GET' : 'POST', credentials: 'same-origin', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error('检查更新失败')
      const next = await response.json() as UpdateStatus
      if (controller.signal.aborted) return
      setStatus(next)
      onStatus?.(next)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
      .finally(() => { if (!controller.signal.aborted) setPending(false) })
    return () => controller.abort()
  }, [refresh, onStatus])
  return <div className="pop-body">
    <p>当前版本 {status?.current ?? clientVersion}</p>
    {pending ? <p>正在检查更新…</p> : failed || status?.error ? <p>检查更新失败，请稍后重试。</p>
      : status?.newer ? <p>发现新版本 {status.latest}，在 DSH 插件面板安装。</p> : <p>已是最新版本。</p>}
    <button type="button" className="btn" disabled={pending} onClick={() => setRefresh(count => count + 1)}>重新检查</button>
  </div>
}
