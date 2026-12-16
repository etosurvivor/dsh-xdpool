/**
 * 玻尔·科学空间 routes: paste AccessKeys, list accounts, read the photon wallet.
 *
 * An AccessKey is the channel's credential. The card pastes one, the route
 * verifies it against the official OpenAPI (identity + DeepSeek model options),
 * and stores it. Multiple keys are the default: each key is one account, and the
 * card lists them all. A key is never echoed back to a page.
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
import { bohriumOpenApiCatalog, bohriumOpenApiWallet, bohriumVerifiedCredential } from './bohrium-openapi.ts'
import {
  bohriumAccountId,
  isBohriumAccessKey,
  readBohriumCredentials,
  removeAllBohriumCredentials,
  removeBohriumCredential,
  saveBohriumCredential,
} from './bohrium-store.ts'
import {
  BOHRIUM_CREDIT_UNIT,
  BOHRIUM_KEYS_PAGE,
  BOHRIUM_PROVIDER_ID,
  BOHRIUM_PROVIDER_NAME,
  bohriumModelDisplayName,
  type BohriumCredential,
} from './bohrium-protocol.ts'

/** The routes' dependencies. */
export interface BohriumRouteOptions {
  trustedHosts?: () => TrustedHosts
  /** Called after a credential is saved or removed so the picker can refresh. */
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

/** A stored key as the card may see it: never the key itself. */
function strip(credential: BohriumCredential): Record<string, unknown> {
  return {
    id: bohriumAccountId(credential.accessKey),
    ...(credential.nickname === undefined ? {} : { nickname: credential.nickname }),
    ...(credential.userId === undefined ? {} : { userId: credential.userId }),
    ...(credential.orgId === undefined ? {} : { orgId: credential.orgId }),
  }
}

/** Mount the Bohrium routes. */
export function registerBohriumRoutes(ctx: Context, deps: BohriumRouteOptions = {}): void {
  ctx.effect(() => {
    const trust = (req: IncomingMessage): boolean => originTrusted(req, deps.trustedHosts?.() ?? [])

    const disposeSession = ctx.webServer.register({
      kind: 'exact',
      path: POOL_BOHRIUM_SESSION_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!trust(req)) return json(res, 403, { error: 'origin-not-trusted' })
        try {
          if (req.method === 'DELETE') {
            const body = await readBody(req)
            const id = typeof body['accountId'] === 'string' ? body['accountId'] : ''
            if (id === '') await removeAllBohriumCredentials()
            else {
              const existing = await readBohriumCredentials()
              const target = existing.find(entry => bohriumAccountId(entry.accessKey) === id)
              if (target !== undefined) await removeBohriumCredential(target.accessKey)
            }
            deps.adopted?.()
            const left = await readBohriumCredentials()
            return json(res, 200, { ok: true, signedIn: left.length > 0, accounts: left.map(strip) })
          }
          if (req.method === 'POST') {
            const body = await readBody(req)
            const raw = typeof body['credential'] === 'string'
              ? body['credential']
              : typeof body['apiKey'] === 'string' ? body['apiKey'] : ''
            const accessKey = raw.trim()
            if (accessKey === '') return json(res, 200, { ok: false, reason: '请填入玻尔的 AccessKey' })
            if (!isBohriumAccessKey(accessKey)) {
              return json(res, 200, { ok: false, reason: '这不是一个有效的 AccessKey（应为 32 位十六进制）' })
            }
            let verified: { credential: BohriumCredential; models: number }
            try {
              verified = await bohriumVerifiedCredential(accessKey, new AbortController().signal)
            } catch (error: unknown) {
              return json(res, 200, {
                ok: false,
                reason: `凭据验证失败：${error instanceof Error ? error.message : String(error)}`,
              })
            }
            await saveBohriumCredential(verified.credential)
            deps.adopted?.()
            return json(res, 200, {
              ok: true,
              signedIn: true,
              accountId: bohriumAccountId(accessKey),
              modelCount: verified.models,
              keysPage: BOHRIUM_KEYS_PAGE,
            })
          }
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          const accounts = await readBohriumCredentials()
          const first = accounts[0]
          const catalog = first === undefined
            ? { models: [] }
            : await bohriumOpenApiCatalog(first.accessKey, new AbortController().signal)
          return json(res, 200, {
            ok: true,
            signedIn: accounts.length > 0,
            accounts: accounts.map(strip),
            name: BOHRIUM_PROVIDER_NAME,
            provider: BOHRIUM_PROVIDER_ID,
            keysPage: BOHRIUM_KEYS_PAGE,
            ...(catalog.error === undefined ? {} : { warning: catalog.error }),
            models: catalog.models.map(model => ({
              id: model.id,
              name: bohriumModelDisplayName(model),
              ...(model.description === undefined ? {} : { description: model.description }),
              contextWindow: model.contextWindow,
              inputModalities: model.input,
            })),
            catalog:
              catalog.error === undefined
                ? 'live'
                : 'status' in catalog && (catalog.status === 401 || catalog.status === 403) ? 'auth' : 'error',
          })
        } catch (error: unknown) {
          return json(res, 500, { error: error instanceof Error ? error.message : String(error) })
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
          const accounts = await readBohriumCredentials()
          if (accounts.length === 0) return json(res, 200, { ok: true, signedIn: false })
          // One photon read per key: every key is its own account and its own
          // balance, the same shape the card's per-account rows expect.
          const rows = await Promise.all(accounts.map(async (account) => {
            const wallet = await bohriumOpenApiWallet(account.accessKey, new AbortController().signal)
            return {
              id: bohriumAccountId(account.accessKey),
              ...(wallet.total === undefined ? {} : { total: wallet.total }),
              ...(wallet.error === undefined ? {} : { error: wallet.error }),
            }
          }))
          const total = rows.reduce((sum, row) => sum + (row.total ?? 0), 0)
          const firstError = rows.find(row => row.error !== undefined)?.error
          return json(res, 200, {
            ok: firstError === undefined,
            signedIn: true,
            unit: BOHRIUM_CREDIT_UNIT,
            total,
            accounts: rows,
            ...(firstError === undefined ? {} : { error: firstError }),
          })
        } catch (error: unknown) {
          return json(res, 200, { ok: false, signedIn: true, error: error instanceof Error ? error.message : String(error) })
        }
      },
    })

    return () => {
      disposeWallet()
      disposeSession()
    }
  })
}
