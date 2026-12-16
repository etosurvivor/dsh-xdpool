/**
 * Read the local 玻尔·科学空间 desktop client's login state, read-only.
 *
 * The client is a WebKit app; its session lives in the WKWebView localStorage
 * database (`localstorage.sqlite3`, table `ItemTable`). The two keys that matter
 * are `scix-auth:prod` (a UTF-16LE JSON document holding `state.token`,
 * `state.userId` and `state.isLoggedIn`) and `scix-auth-token:prod` (the raw
 * token).
 *
 * NOTHING HERE WRITES. The credential remains owned by the Bohrium client:
 * logging out there removes or invalidates the values, and the next read
 * reports "no session". That is the whole point of reusing the desktop session
 * rather than copying a token into plugin storage.
 *
 * @module dsh-xdpool/bohrium-local-session
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** The login state one local read found. */
export interface BohriumLocalSession {
  token: string
  userId?: string
  orgId?: string
  /** JWT `exp` in epoch milliseconds, when the token carries one. */
  expiresAt?: number
}

/** The WKWebView localStorage table names. */
const AUTH_KEY = 'scix-auth:prod'
const TOKEN_KEY = 'scix-auth-token:prod'
const STORAGE_FILE = 'localstorage.sqlite3'
/** `WebsiteData/Default/<hash>/<hash>/LocalStorage/localstorage.sqlite3` is five levels deep. */
const MAX_SEARCH_DEPTH = 10

/** A file path override, for tests and for a client installed elsewhere. */
function envStorageFile(): string | undefined {
  const value = process.env['BOHRIUM_LOCAL_STORAGE_FILE']
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Every top-level root the desktop client may keep its WebKit data under. */
function searchRoots(): string[] {
  const home = homedir()
  if (process.platform === 'darwin') {
    return [
      join(home, 'Library', 'WebKit', 'com.bohrium.scix'),
      join(home, 'Library', 'Application Support', 'com.bohrium.scix'),
      join(home, 'Library', 'Caches', 'com.bohrium.scix'),
    ]
  }
  if (process.platform === 'win32') {
    const local = process.env['LOCALAPPDATA']
    const roaming = process.env['APPDATA']
    return [
      ...(typeof local === 'string' && local !== '' ? [join(local, 'com.bohrium.scix')] : []),
      ...(typeof roaming === 'string' && roaming !== '' ? [join(roaming, 'com.bohrium.scix')] : []),
    ]
  }
  return [
    join(home, '.local', 'share', 'com.bohrium.scix'),
    join(home, '.config', 'com.bohrium.scix'),
  ]
}

/** Find every `localstorage.sqlite3` under one root without following symlinks. */
function findStorageFiles(root: string, depth = 0, found: { path: string; modified: number }[] = []): typeof found {
  if (depth > MAX_SEARCH_DEPTH) return found
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) {
      findStorageFiles(path, depth + 1, found)
    } else if (entry.isFile() && entry.name === STORAGE_FILE) {
      try {
        found.push({ path, modified: statSync(path).mtimeMs })
      } catch {
        // A file that disappeared between readdir and stat is simply absent.
      }
    }
  }
  return found
}

/** The newest local storage database on this machine. */
function findStorageFile(): string | undefined {
  const files: { path: string; modified: number }[] = []
  for (const root of searchRoots()) {
    if (existsSync(root)) findStorageFiles(root, 0, files)
  }
  files.sort((left, right) => right.modified - left.modified)
  return files[0]?.path
}

/**
 * Decode one `ItemTable.value`.
 *
 * WebKit stores localStorage strings as UTF-16LE blobs. Older fixtures and
 * some other SQLite writers store UTF-8, so the ASCII-start heuristic picks the
 * encoding instead of assuming one.
 */
function decodeValue(value: unknown): string {
  if (typeof value === 'string') return value.replace(/\u0000+$/u, '')
  if (!(value instanceof Uint8Array)) return ''
  const bytes = Buffer.from(value)
  if (bytes.length === 0) return ''
  const looksUtf16 = bytes.length % 2 === 0
    && (bytes[1] === 0 || (bytes[0] === 0xff && bytes[1] === 0xfe))
  const text = looksUtf16
    ? bytes.toString('utf16le')
    : bytes.toString('utf8')
  return text.replace(/^\uFEFF/u, '').replace(/\u0000+$/u, '')
}

/** Decode the JWT payload without verifying it (the upstream verifies the signature). */
function jwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Turn a token plus the client's recorded account id into the session shape. */
function describe(token: string, recordedUserId?: string): BohriumLocalSession | undefined {
  const payload = jwtPayload(token)
  const exp = payload?.['exp']
  if (typeof exp === 'number' && Number.isFinite(exp)) {
    const expiresAt = exp * 1000
    if (expiresAt <= Date.now()) return undefined
  }
  const identity = payload?.['identity']
  const identityRecord = identity !== null && typeof identity === 'object'
    ? identity as Record<string, unknown>
    : undefined
  const userId = identityRecord?.['userId'] ?? recordedUserId
  const orgId = identityRecord?.['orgId']
  return {
    token,
    ...(userId === undefined || userId === null ? {} : { userId: String(userId) }),
    ...(orgId === undefined || orgId === null ? {} : { orgId: String(orgId) }),
    ...(typeof exp === 'number' && Number.isFinite(exp) ? { expiresAt: exp * 1000 } : {}),
  }
}

/**
 * Read the logged-in Bohrium session, or `undefined` when the client is signed
 * out, the storage database is absent, or the stored token has expired.
 *
 * @param options - `file` overrides discovery, used by tests and unusual installs.
 */
export function readBohriumSession(options: { file?: string | undefined } = {}): BohriumLocalSession | undefined {
  const file = options.file ?? envStorageFile() ?? findStorageFile()
  if (file === undefined) return undefined
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(file, { readOnly: true })
    const rows = database.prepare('SELECT key, value FROM ItemTable WHERE key = ? OR key = ?')
      .all(AUTH_KEY, TOKEN_KEY) as { key: string; value: unknown }[]
    let authState: Record<string, unknown> | undefined
    let rawToken: string | undefined
    for (const row of rows) {
      const text = decodeValue(row.value).trim()
      if (row.key === AUTH_KEY) {
        try {
          const parsed = JSON.parse(text) as unknown
          const state = parsed !== null && typeof parsed === 'object'
            ? (parsed as Record<string, unknown>)['state']
            : undefined
          if (state !== null && typeof state === 'object') authState = state as Record<string, unknown>
        } catch {
          // A malformed auth document falls through to the raw token key.
        }
      } else if (row.key === TOKEN_KEY) {
        // The raw key is normally the bare JWT; accept a JSON-quoted string too.
        try {
          const parsed = JSON.parse(text) as unknown
          rawToken = typeof parsed === 'string' ? parsed : text
        } catch {
          rawToken = text
        }
      }
    }
    if (authState !== undefined) {
      if (authState['isLoggedIn'] === false) return undefined
      const token = typeof authState['token'] === 'string' ? authState['token'] : undefined
      if (token === undefined || token === '') return undefined
      const recorded = authState['userId']
      return describe(token, recorded === undefined || recorded === null ? undefined : String(recorded))
    }
    if (rawToken === undefined || rawToken === '') return undefined
    return describe(rawToken)
  } catch {
    // Missing/unreadable database, a locked WAL, or a shape change: no session
    // is the safe answer — never a token from somewhere else.
    return undefined
  } finally {
    try {
      database?.close()
    } catch {
      // Closing a read-only handle cannot affect the client's data.
    }
  }
}
