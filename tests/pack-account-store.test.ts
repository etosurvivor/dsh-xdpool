import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')
const account = { id: 'fixture-id', provider: 'trae', credentialRef: 'fixture-ref' }
const disabledModels = { trae: { 'sample-model': true } }
type Snapshot = {
  accounts: readonly (typeof account)[]
  disabledModels: Record<string, Record<string, boolean>>
}

/** Exercise the actual bundled pool without touching the host's accounts. */
function setup(initial?: Snapshot) {
  const poolSource = pack.match(/var AccountPool = class \{[\s\S]+?\n\};\nasync function providerCatalogVisible/u)?.[0]
  const sanitizers = pack.match(/function sanitizeDisabledModels\([\s\S]+?(?=\nvar SettingsStore = class)/u)?.[0]
  if (poolSource === undefined || sanitizers === undefined) throw new Error('Could not locate the bundled account pool')
  const save = vi.fn(async (_snapshot: Snapshot) => {})
  const warn = vi.fn()
  const unset = vi.fn(async (_ref: string) => {})
  const Pool = runInNewContext(`${sanitizers}\n${poolSource.split('\nasync function providerCatalogVisible')[0]}\nAccountPool`, {
    createChannelPackStore: () => ({ kind: 'settings', load: () => initial, save }),
    createPermanentLockStore: () => ({ kind: 'file', load: () => ({ exists: true, locks: {} }), save: async () => {} }),
    credentialRef: (ref: string) => ref,
  }) as new (ctx: unknown) => {
    readAccounts(): Snapshot['accounts']
    writeAccounts(accounts: Snapshot['accounts']): Promise<void>
    removeAccount(id: string): Promise<void>
    addAccount(entry: typeof account): Promise<void>
    replaceAll(accounts: Snapshot['accounts'], disabled: Snapshot['disabledModels']): Promise<void>
  }
  return { pool: new Pool({ logger: { warn }, credentials: { unset } }), save, warn, unset }
}

describe('the channel pack handles empty account snapshots', () => {
  it('keeps existing accounts and model settings when the first write is an empty snapshot', async () => {
    const initial = { accounts: [account], disabledModels }
    const { pool, save, warn } = setup(initial)
    await pool.writeAccounts([])
    expect(pool.readAccounts()).toEqual([account])
    expect(save).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledOnce()

    const added = { ...account, id: 'second' }
    await pool.addAccount(added)
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ accounts: [account, added], disabledModels }))
  })

  it('persists deleting the last account without clearing model settings', async () => {
    const { pool, save, unset } = setup({ accounts: [account], disabledModels })
    await pool.removeAccount(account.id)
    expect(unset).toHaveBeenCalledWith(account.credentialRef)
    expect(pool.readAccounts()).toEqual([])
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ accounts: [], disabledModels }))
  })

  it('can still save the first account for an empty pool', async () => {
    const { pool, save, warn } = setup()
    await pool.addAccount(account)
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ accounts: [account] }))
    expect(warn).not.toHaveBeenCalled()
  })

  it('still replaces accounts and model settings when explicitly importing a backup', async () => {
    const { pool, save, warn } = setup({ accounts: [account], disabledModels })
    const restoredModels = { codearts: { other: true } }
    await pool.replaceAll([], restoredModels)
    expect(pool.readAccounts()).toEqual([])
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ accounts: [], disabledModels: restoredModels }))
    expect(warn).not.toHaveBeenCalled()
  })
})
