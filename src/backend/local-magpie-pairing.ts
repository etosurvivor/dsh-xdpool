import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import { originTrusted } from '../origin-trust.ts'
import { POOL_MAGPIE_PAIR_START_PATH, POOL_MAGPIE_PAIR_STATUS_PATH } from '../status-paths.ts'
import { POOL_VERSION } from '../version.ts'
import { MagpieControlClient } from './magpie-client.ts'
import { readPairing, writePairing } from './pairing-store.ts'
import { MAGPIE_CONTROL_DEFAULT } from './protocol.ts'

export function installLocalMagpiePairing(ctx: Context, getControlUrl: () => string | undefined): void {
  let pending: { client: MagpieControlClient; requestId: string } | undefined
  ctx.inject(['webServer'], webCtx => {
    const register = (path: string, method: 'GET' | 'POST', run: (req: IncomingMessage) => Promise<unknown>) =>
      webCtx.webServer.register({ kind: 'exact', path, handler: async (req, res) => {
        const respond = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        if (!originTrusted(req)) return respond(403, { ok: false, error: { message: '配对需要从本机发起' } })
        if (req.method !== method) return respond(405, { ok: false, error: { message: 'method not allowed' } })
        try { respond(200, await run(req)) }
        catch (error) { respond(502, { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }) }
      } })
    const start = register(POOL_MAGPIE_PAIR_START_PATH, 'POST', async () => {
      const configured = getControlUrl()
      const controlUrl = configured && configured !== MAGPIE_CONTROL_DEFAULT
        ? configured : readPairing()?.controlUrl ?? MAGPIE_CONTROL_DEFAULT
      const client = new MagpieControlClient({ baseUrl: controlUrl })
      const challenge = await client.startPairing('Heybash-Xdpool', POOL_VERSION)
      pending = { client, requestId: challenge.requestId }
      return { ok: true, requestId: challenge.requestId, code: challenge.code, expiresAt: challenge.expiresAt }
    })
    const status = register(POOL_MAGPIE_PAIR_STATUS_PATH, 'GET', async req => {
      const requestId = new URL(req.url ?? '/', MAGPIE_CONTROL_DEFAULT).searchParams.get('requestId')
      const current = pending
      if (current === undefined || current.requestId !== requestId) {
        return { ok: false, error: { message: '配对请求已失效，请重新发起' } }
      }
      const reply = await current.client.pairStatus(current.requestId)
      if (pending !== current) return { ok: false, error: { message: '配对请求已变更' } }
      if (reply.status === 'approved') {
        if (reply.token === undefined) throw new Error('Bridge 没有返回配对凭据')
        writePairing({ version: 1, controlUrl: current.client.baseUrl, token: reply.token,
          ...(reply.clientId === undefined ? {} : { clientId: reply.clientId }), savedAt: new Date().toISOString() })
      }
      if (reply.status !== 'pending') pending = undefined
      return { ok: true, status: reply.status, paired: reply.status === 'approved' }
    })
    webCtx.effect(() => () => { start(); status() })
  })
}
