/**
 * Where the Bohrium AccessKeys live.
 *
 * 玻尔 is configured with AccessKeys the user creates in the Bohrium portal
 * (`bohrium.com/settings/account`). Each key is one account, and the store is a
 * list — the same "multi-account is the default" rule every other channel in
 * this plugin follows. The key is the credential the official OpenAPI takes as
 * `Authorization: Bearer <key>`, and it lets xdpool call that API with no
 * desktop client running at all.
 *
 * Written by the plugin's own paste-login route, atomically and readable only
 * by its owner. A key is never echoed back to a page.
 *
 * @module dsh-xdpool/bohrium-store
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pluginDataDir } from './ignored.ts'
import { withStoreLock } from './store-lock.ts'
import type { BohriumCredential } from './bohrium-protocol.ts'

/** The file the credentials live in. */
const FILE = 'bohrium-accounts.json'

/** Absolute path of the credential file. */
export function bohriumAccountsPath(): string {
  return join(pluginDataDir(), FILE)
}

/** Whether a value is a usable stored credential. */
function asCredential(value: unknown): BohriumCredential | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Partial<BohriumCredential>
  if (typeof record.accessKey !== 'string' || record.accessKey === '') return undefined
  return {
    accessKey: record.accessKey,
    ...(typeof record.nickname === 'string' && record.nickname !== '' ? { nickname: record.nickname } : {}),
    ...(typeof record.userId === 'string' && record.userId !== '' ? { userId: record.userId } : {}),
    ...(typeof record.orgId === 'string' && record.orgId !== '' ? { orgId: record.orgId } : {}),
  }
}

/** Every stored credential. A missing or malformed file answers with an empty list. */
export async function readBohriumCredentials(): Promise<readonly BohriumCredential[]> {
  try {
    const parsed = JSON.parse(await readFile(bohriumAccountsPath(), 'utf8')) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.map(asCredential).filter((entry): entry is BohriumCredential => entry !== undefined)
  } catch {
    return []
  }
}

/** Write the whole list atomically, readable only by its owner: it holds live credentials. */
async function writeCredentials(credentials: readonly BohriumCredential[]): Promise<void> {
  const target = bohriumAccountsPath()
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.tmp`
  await writeFile(temporary, JSON.stringify(credentials, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, target)
}

/** Add or replace one key. */
export async function saveBohriumCredential(credential: BohriumCredential): Promise<void> {
  return await withStoreLock(bohriumAccountsPath(), async () => {
    const existing = await readBohriumCredentials()
    const next = existing.filter(entry => entry.accessKey !== credential.accessKey)
    next.push(credential)
    await writeCredentials(next)
  })
}

/** Forget one key. */
export async function removeBohriumCredential(accessKey: string): Promise<void> {
  const existing = await readBohriumCredentials()
  await writeCredentials(existing.filter(entry => entry.accessKey !== accessKey))
}

/** Forget everything. */
export async function removeAllBohriumCredentials(): Promise<void> {
  try {
    await unlink(bohriumAccountsPath())
  } catch {
    // Nothing to remove is the state the caller wanted.
  }
}

/** The key a request should use. */
export async function defaultBohriumCredential(): Promise<BohriumCredential | undefined> {
  const all = await readBohriumCredentials()
  return all[0]
}

/**
 * Whether a pasted string can be a Bohrium AccessKey.
 *
 * The portal issues a 32-character lowercase hex string. Anything else is
 * refused before it is stored, so a mistyped paste cannot silently look like a
 * credential the plugin will keep trying.
 */
export function isBohriumAccessKey(value: string): boolean {
  return /^[0-9a-f]{32}$/u.test(value.trim())
}

/**
 * A stable, non-secret id for one stored key.
 *
 * The account list the card shows must not carry the key itself; a short digest
 * identifies the row for delete/refresh without exposing it.
 */
export function bohriumAccountId(accessKey: string): string {
  return `bohrium:${accessKey.slice(0, 6)}`
}
