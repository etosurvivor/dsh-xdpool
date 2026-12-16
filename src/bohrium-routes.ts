/**
 * 玻尔·科学空间 routes: report the desktop client's session and photon wallet.
 *
 * There is deliberately no sign-in and no sign-out here. The login state belongs
 * to the Bohrium desktop client; this plugin only reads it. A POST/DELETE is
 * refused with a sentence naming where the session actually lives, rather than
 * quietly clearing a credential the user still needs in that client.
 *
 * @module dsh-xdpool/bohrium-routes
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  POOL_BOHRIUM_SESSION_PATH,
  POOL_BOHRIUM_WALLET_PATH,
} from './status-paths.ts'
import { originTrusted, type TrustedHosts } from './origin-trust.ts'
import { readBohriumSession } from './bohrium-local-session.ts'
import { bohriumCatalog, bohriumWallet } from './bohrium-upstream.ts'
import { discoverBohriumHost } from './bohrium-host-bridge.ts'
import {
  BOHRIUM_CREDIT_UNIT,
  BOHRIUM_PROVIDER_ID,
  BOHRIUM_PROVIDER_NAME,
  bohriumModelDisplayName,
} from './bohrium-protocol.ts'

/** The routes' dependencies. */
export interface BohriumRouteOptions {
  /** Test seam: read the session from this file instead of discovering it. */
  storageFile?: string | undefined
  trustedHosts?: () => TrustedHosts
  /** Called after the session is confirmed so the picker can refresh. */
  adopted?: () => void
}

/** Write JSON. */
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** Read a JSON body. */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/** Mount the Bohrium routes. */
export function registerBohriumRoutes(ctx: Context, deps: BohriumRouteOptions = {}): void {
  ctx.effect(() => {
    const trust = (req: IncomingMessage): boolean => originTrusted(req, deps.trustedHosts?.() ?? [])
    const session = () => readBohriumSession(deps.storageFile === undefined ? {} : { file: deps.storageFile })

    const disposeSession = ctx.webServer.register({
      kind: 'exact',
      path: POOL_BOHRIUM_SESSION_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          if (req.method === 'POST' || req.method === 'DELETE') {
            await readBody(req)
            return json(res, 405, {
              ok: false,
              error: '玻尔·科学空间的登录状态由本机客户端管理，这个渠道只读取，不会登录或退出。请在客户端里操作。',
            })
          }
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          const current = session()
          if (current === undefined) {
            return json(res, 200, {
              ok: true,
              signedIn: false,
              hostReady: false,
              accounts: [],
              name: BOHRIUM_PROVIDER_NAME,
              provider: BOHRIUM_PROVIDER_ID,
              models: [],
              hint: '请先在本机「玻尔·科学空间」客户端登录，然后重新读取。',
            })
          }
          const catalog = await bohriumCatalog(current.token)
          // A logged-in client is not the same as a running one: model calls go
          // through the client's Brain host, so report whether it answers now.
          const host = await discoverBohriumHost().catch(() => undefined)
          const account = {
            id: current.userId ?? 'bohrium:local',
            ...(current.userId === undefined ? {} : { nickname: `玻尔账号 ${current.userId}` }),
          }
          return json(res, 200, {
            ok: true,
            signedIn: true,
            hostReady: host !== undefined,
            accounts: [account],
            name: BOHRIUM_PROVIDER_NAME,
            provider: BOHRIUM_PROVIDER_ID,
            ...(current.userId === undefined ? {} : { userId: current.userId }),
            ...(current.orgId === undefined ? {} : { orgId: current.orgId }),
            ...(current.expiresAt === undefined ? {} : { expiresAt: current.expiresAt }),
            ...(host === undefined
              ? { hint: '已登录，但没有检测到正在运行的「玻尔·科学空间」客户端；对话需要客户端保持打开。' }
              : {}),
            ...(catalog.error === undefined ? {} : { warning: catalog.error }),
            models: catalog.models.map(model => ({
              id: model.id,
              // The card parses `Name · x0.11` into its rate badge, the same
              // shape every other channel's listing uses.
              name: bohriumModelDisplayName(model),
              ...(model.description === undefined ? {} : { description: model.description }),
              contextWindow: model.contextWindow,
              ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
              inputModalities: model.input,
              efforts: model.efforts,
            })),
            catalog:
              catalog.error === undefined
                ? 'live'
                : catalog.status === 401 || catalog.status === 403 ? 'auth' : 'error',
          })
        } catch (error: unknown) {
          return json(res, 200, {
            ok: false,
            signedIn: false,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
    })

    const disposeWallet = ctx.webServer.register({
      kind: 'exact',
      path: POOL_BOHRIUM_WALLET_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        try {
          const current = session()
          if (current === undefined) return json(res, 200, { ok: true, signedIn: false })
          const wallet = await bohriumWallet(current.token)
          return json(res, 200, {
            ok: wallet.error === undefined,
            signedIn: true,
            unit: BOHRIUM_CREDIT_UNIT,
            ...wallet,
            ...(wallet.error === undefined ? {} : { error: wallet.error }),
          })
        } catch (error: unknown) {
          return json(res, 200, {
            ok: false,
            signedIn: true,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
    })

    return () => {
      disposeWallet()
      disposeSession()
      deps.adopted?.()
    }
  })
}
