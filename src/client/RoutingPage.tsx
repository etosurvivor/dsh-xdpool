/**
 * The routing page: chains that are themselves models.
 *
 * A chain reads as one model id to the picker (`combo:<slug>`), and at call time
 * it is tried member by member until one answers. The point of the page is to
 * make ORDER visible and editable — order is the whole semantics, so members
 * render as a numbered list and never as an unordered set of tags.
 *
 * Split out of {@link ./PoolCard} for the same reason as the aggregate page: it
 * reads its own document (`POOL_COMBOS_PATH`) and must not ride the pool card's
 * 30-second poll. Opening the page or saving chains reads its own document.
 *
 * Two deliberate honesty choices, both about not lying to the user:
 *
 * 1. A member the roster lost is shown, not silently dropped. The server keeps
 *    the chain verbatim and reports the unresolved ids; the panel prints them.
 *    Dropping them would make the panel look correct while a different model
 *    quietly answered.
 * 2. `missing` is only a WARNING, never a block on saving. The user may be
 *    configuring a chain for a key they intend to paste in next. Refusing the
 *    save would be a worse lie than the warning.
 *
 * @module dsh-xdpool/client/RoutingPage
 */
import { channelMemberOf, flattenMember, memberForOwner } from '../member-id.ts'
import { REGISTERED_CHANNELS } from '../channel-roster.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  POOL_COMBOS_PATH,
  POOL_COMBOS_SAVE_PATH,
  type PoolWebCombo,
  type PoolWebComboCandidate,
  type PoolWebCombosStatus,
} from '../status-paths.ts'
import type { XdPoolSettingsKey } from './locales.ts'
import { ROUTING_CARD_CSS } from './styles.ts'
import { THEMED_CONTROLS_CSS } from './themed-controls.css.ts'
import { PageHero } from './shell.tsx'
import { BrandTile } from './brand-tile.tsx'
import { channelIcon, channelInitials } from './channel-icons.ts'
/** The translator the settings section injects; the page renders every string through it. */
type Translate = (key: XdPoolSettingsKey, params?: Record<string, unknown>) => string
/** Props delivered by the slot wrapper in {@link ./PoolCard}. */
export interface RoutingPageProps {
  t?: Translate | undefined
}
/**
 * One chain as this page edits it.
 *
 * Two identities, deliberately: `key` is local to the panel and never sent,
 * `id` is the server's and is undefined until the chain is first saved. Editing
 * is tracked by `key`, not `id`, because a chain being written for the first
 * time has no id yet and still has to be editable.
 */
interface ChainDraft {
  key: string
  id?: string | undefined
  name: string
  /**
   * The chain as PLATFORM GROUPS — the edit model.
   *
   * Two levels, because that is the order the router walks: platform order, then
   * model order inside each platform. A flat member list can express the same
   * sequence but cannot show the grouping, so moving "all of WorkBuddy's models
   * together" meant moving them one at a time and hoping none was missed.
   *
   * Model ids inside a group are BARE; the `provider/` prefix is derived from
   * `owner` when the draft is flattened for saving.
   */
  platforms: Array<{ owner: string; models: string[] }>
  /**
   * The member sequence to SAVE, in the order it will actually be walked.
   *
   * Kept beside `platforms` rather than always derived from them, because grouping
   * is LOSSY for an interleaved chain: `hy3 → opencode/x → glm-5.3` collapses to
   * `hy3 → glm-5.3 → opencode/x` once both pool models share a group. That is the
   * right shape for the two-level model, but re-deriving it on every render would
   * silently rewrite the routing priority of a chain the user never touched — a save
   * that reorders their fallbacks without asking.
   *
   * So: `flat` starts as exactly what the server sent, and only an EDIT of the
   * platform structure recomputes it. Opening a chain and pressing Save therefore
   * preserves its order.
   */
  flat: string[]
  strategy: 'fallback' | 'round-robin'
  stickyLimit: number
  enabled: boolean
}
/**
 * Flatten a draft into the member ids the server stores.
 *
 * Platform order first, then model order within each platform. Duplicates are
 * dropped: the same pair twice would spend two attempts on one endpoint and report
 * a fallback that never happened. A pool model is its bare id; anything else is
 * `owner/model`, the same composite id the aggregate catalog publishes.
 */
export function flattenDraft(platforms: ChainDraft['platforms']): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const platform of platforms) {
    for (const model of platform.models) {
      const id = flattenMember(platform.owner, model)
      if (seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
  }
  return out
}
export function draftOf(combo: PoolWebCombo): ChainDraft {
  /**
   * `missing` members are kept, grouped under their own owner, so the editor shows
   * the chain the user actually configured rather than the shorter one the roster
   * can serve right now. Dropping them would make a save silently delete members
   * the user never asked to remove — the "保存了没法用" class of data loss.
   */
  /**
   * A chain read from disk may be missing `platforms` entirely — an older shape, a
   * hand-edited file, or a partial write — and either level can be absent:
   * `platforms` itself, or one group's `models` array inside it.
   *
   * Both used to be spread unguarded, so a chain in either state crashed the whole
   * routing page with `Cannot read properties of undefined (reading 'length')` — a
   * message that names neither the chain nor the field, leaving nothing to act on.
   * Normalising here means every reader below can treat the shape as total.
   */
  const platforms = (Array.isArray(combo.platforms) ? combo.platforms : [])
    .filter(group => group !== null && typeof group === 'object')
    .map(group => {
      const owner = typeof group.owner === 'string' ? group.owner : 'workbuddy'
      return { owner, models: Array.isArray(group.models)
        ? [...new Set((group.models as unknown[]).filter((model): model is string => typeof model === 'string').map(model => memberForOwner(owner, model)))]
        : [] }
    })
  const known = new Set(Array.isArray(combo.models) ? combo.models : [])
  for (const modelId of Array.isArray(combo.missing) ? combo.missing : []) {
    if (known.has(modelId)) continue
    const channel = channelMemberOf(modelId)
    const slash = modelId.indexOf('/')
    const owner = channel?.channel ?? (slash === -1 ? 'workbuddy' : modelId.slice(0, slash))
    const model = channel?.model ?? memberForOwner(owner, slash === -1 ? modelId : modelId.slice(slash + 1))
    const group = platforms.find(entry => entry.owner === owner)
    if (group === undefined) platforms.push({ owner, models: [model] })
    else if (!group.models.includes(model)) group.models.push(model)
  }
  return {
    key: combo.id,
    id: combo.id,
    name: combo.name,
    platforms,
    // EXACTLY what the server says the chain is, in its order. Not
    // `flattenDraft(platforms)`: grouping is lossy for an interleaved chain, so
    // deriving it here would reorder the user's fallbacks the moment the page
    // rendered, and the next Save would write that new order back.
    flat: Array.isArray(combo.configuredModels) ? [...combo.configuredModels] : [
      ...(Array.isArray(combo.models) ? combo.models : []),
      ...(Array.isArray(combo.missing) ? combo.missing : [])
        .filter(id => !(Array.isArray(combo.models) ? combo.models : []).includes(id)),
    ],
    strategy: combo.strategy,
    stickyLimit: combo.stickyLimit,
    enabled: combo.enabled,
  }
}
function blankDraft(): ChainDraft {
  return {
    key: `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: '',
    platforms: [],
    flat: [],
    strategy: 'fallback',
    stickyLimit: 1,
    enabled: true,
  }
}
/** Compact counts: 1_260_000 -> "1.3M". Chains quote context windows, so this is load-bearing. */
function compact(value: number): string {
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`
  if (value >= 1_000) return `${Math.round(value / 100) / 10}K`
  return String(value)
}

/** Match the server's minimum over members it can currently resolve. */
export function draftContextWindow(models: readonly string[], candidates: ReadonlyMap<string, PoolWebComboCandidate>): number | undefined {
  const windows = models.map(id => candidates.get(id)?.contextWindow)
    .filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
  return windows.length === 0 ? undefined : Math.min(...windows)
}
function decodeCombos(value: unknown): PoolWebCombosStatus {
  const document = value as Partial<PoolWebCombosStatus> | null
  if (document == null || !Array.isArray(document.combos) || !Array.isArray(document.candidates)) {
    throw new Error('Invalid route list response')
  }
  return document as PoolWebCombosStatus
}

async function readCombos(signal?: AbortSignal): Promise<PoolWebCombosStatus> {
  const response = await fetch(POOL_COMBOS_PATH, {
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    ...signal === undefined ? {} : { signal },
  })
  const value: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const detail = value as { error?: string } | undefined
    throw new Error(detail?.error ?? `HTTP ${response.status}`)
  }
  return decodeCombos(value)
}

/** Preserve the saved order whenever the grouped editor has not changed it. */
export function routeSaveEntry(draft: ChainDraft) {
  const grouped = flattenDraft(draft.platforms)
  const preservesOrder = grouped.length === draft.flat.length && grouped.every((id, index) => id === draft.flat[index])
  return {
    ...draft.id === undefined ? {} : { id: draft.id },
    name: draft.name.trim(),
    // When present, the server uses platforms as the authoritative order.
    ...(preservesOrder ? { platforms: draft.platforms } : {}),
    models: draft.flat,
    strategy: draft.strategy,
    stickyLimit: draft.stickyLimit,
    enabled: draft.enabled,
  }
}

function sameRoute(left: ChainDraft, right: ChainDraft): boolean {
  return left.id === right.id && left.name === right.name && left.enabled === right.enabled
    && left.strategy === right.strategy && left.stickyLimit === right.stickyLimit
    && left.flat.length === right.flat.length && left.flat.every((id, index) => id === right.flat[index])
}

type Editor = { draft: ChainDraft; original?: ChainDraft }

export function RoutingPage({ t }: RoutingPageProps) {
  const [status, setStatus] = useState<PoolWebCombosStatus | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [flash, setFlash] = useState<{ text: string; ok: boolean } | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [editor, setEditor] = useState<Editor | undefined>(undefined)
  const [confirming, setConfirming] = useState<ChainDraft | undefined>(undefined)
  const editorRef = useRef<HTMLElement | null>(null)
  const mounted = useRef(true)
  const writeInFlight = useRef(false)
  const revision = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const editorKey = editor?.draft.key
  useEffect(() => {
    if (editorKey === undefined) return
    editorRef.current?.scrollIntoView({ block: 'start' })
    editorRef.current?.querySelector<HTMLInputElement>('input[type="text"]')?.focus({ preventScroll: true })
  }, [editorKey])
  const load = useCallback(async (signal: AbortSignal): Promise<void> => {
    if (writeInFlight.current) return
    const startedAt = revision.current
    try {
      const next = await readCombos(signal)
      if (mounted.current && !signal.aborted && startedAt === revision.current) {
        setStatus(next)
        setError(undefined)
      }
    } catch (cause: unknown) {
      if (mounted.current && !signal.aborted && startedAt === revision.current) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    let pending = false
    const refresh = async (): Promise<void> => {
      if (pending) return
      pending = true
      try { await load(controller.signal) } finally { pending = false }
    }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 5000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [load])

  const drafts = useMemo(() => status?.combos.map(draftOf) ?? [], [status?.combos])
  const candidates = status?.candidates ?? []
  const candidateById = useMemo(() => new Map(candidates.map(candidate => [candidate.id, candidate])), [candidates])
  const roster = useMemo(() => candidates.filter(candidate => candidate.id !== 'workbuddy'), [candidates])

  const persist = async (original: ChainDraft | undefined, update: ChainDraft | undefined): Promise<boolean> => {
    if (status === undefined || writeInFlight.current) return false
    writeInFlight.current = true
    revision.current += 1
    setSaving(true)
    setFlash(undefined)
    try {
      // The endpoint replaces the whole table. Preserve other chains from a fresh
      // read, and stop if the particular chain being changed has moved on.
      const latest = await readCombos()
      if (!mounted.current) return false
      setStatus(latest)
      setError(undefined)
      const saved = latest.combos.map(draftOf)
      const target = original === undefined ? undefined : saved.find(draft => draft.id === original.id)
      if (original !== undefined && (target === undefined || !sameRoute(original, target))) {
        throw new Error(t?.('route.editConflict') ?? 'This chain changed elsewhere. Reopen it and apply your changes again.')
      }
      const next = original === undefined
        ? [...saved, ...(update === undefined ? [] : [update])]
        : saved.flatMap(draft => draft.id !== original.id ? [draft] : update === undefined ? [] : [update])
      const response = await fetch(POOL_COMBOS_SAVE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ combos: next.map(routeSaveEntry) }),
      })
      const value: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const detail = value as { error?: string } | undefined
        throw new Error(detail?.error ?? `HTTP ${response.status}`)
      }
      if (!mounted.current) return false
      const returned = decodeCombos(value)
      setStatus(returned)
      if (returned.combos.length !== next.length) {
        throw new Error(t?.('route.saveRejected') ?? 'The server did not keep this change. Check the chain name and members.')
      }
      setFlash({
        text: update === undefined ? (t?.('route.deleted') ?? 'Chain deleted') : (t?.('route.saved') ?? 'Chain saved'),
        ok: true,
      })
      return true
    } catch (cause: unknown) {
      if (mounted.current) {
        const reason = cause instanceof Error ? cause.message : String(cause)
        setFlash({ text: `${t?.('route.saveFailed') ?? 'Could not save the chain'} · ${reason}`, ok: false })
      }
      return false
    } finally {
      writeInFlight.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const startEditing = (draft?: ChainDraft): void => {
    setConfirming(undefined)
    setFlash(undefined)
    setEditor(draft === undefined ? { draft: blankDraft() } : { draft, original: draft })
  }

  const submitEditor = async (): Promise<void> => {
    if (editor === undefined || editor.draft.name.trim() === '' || editor.draft.flat.length === 0) return
    if (await persist(editor.original, editor.draft) && mounted.current) setEditor(undefined)
  }

  const confirmDelete = async (draft: ChainDraft): Promise<void> => {
    if (await persist(draft, undefined) && mounted.current) setConfirming(undefined)
  }

  return (
    <main className="main dsm-xdpool-themed-controls dsm-xdpool-routing" aria-label={t?.('route.title') ?? 'Routing'}>
      <style>{ROUTING_CARD_CSS + THEMED_CONTROLS_CSS}</style>
      <PageHero
        title={t?.('route.title') ?? 'Routing'}
        sub={t?.('route.sub')}
        actions={<button
          type="button"
          className="btn btn-primary"
          disabled={status === undefined || saving || editor !== undefined}
          onClick={() => { startEditing() }}
        >
          {t?.('route.newChain') ?? 'New chain'}
        </button>}
      />
      <div className="mbody">
        {error === undefined ? null : <p className="dsm-xdpool-panel-error" role="alert">{error}</p>}
        {flash === undefined || editor !== undefined ? null : (
          <p className={flash.ok ? 'note' : 'dsm-xdpool-panel-error'} role={flash.ok ? 'status' : 'alert'}>{flash.text}</p>
        )}
        <section className="sec" aria-label={t?.('route.chainList') ?? 'Routing chains'}>
          <div className="sec-head">
            <h3 className="sec-title">{t?.('route.chainList') ?? 'Routing chains'}</h3>
            {status === undefined ? null : <span className="sec-n num">{drafts.length}</span>}
          </div>
          {status === undefined
            ? (error === undefined ? <p className="note">{t?.('route.loading') ?? 'Reading…'}</p> : null)
            : drafts.length === 0
              ? <p className="note">{t?.('route.empty') ?? 'No chain yet.'}</p>
              : <div className="dsm-xdpool-route-table" role="table" aria-label={t?.('route.chainList') ?? 'Routing chains'}>
                  <div className="dsm-xdpool-route-row dsm-xdpool-route-heading" role="row">
                    <span role="columnheader">{t?.('route.chainName') ?? 'Chain'}</span>
                    <span role="columnheader">{t?.('route.channelSequence') ?? 'Channel order'}</span>
                    <span role="columnheader">{t?.('route.contextTitle') ?? 'Context'}</span>
                    <span role="columnheader">{t?.('route.stateTitle') ?? 'Status'}</span>
                    <span role="columnheader">{t?.('route.actionsTitle') ?? 'Actions'}</span>
                  </div>
                  {drafts.map(draft => (
                    <ChainRow
                      key={draft.key}
                      draft={draft}
                      editable={editorKey === draft.key}
                      busy={saving || editor !== undefined}
                      confirming={confirming?.key === draft.key}
                      candidateById={candidateById}
                      t={t}
                      onEdit={() => { startEditing(draft) }}
                      onDelete={() => {
                        if (confirming?.key === draft.key) void confirmDelete(confirming)
                        else { setConfirming(draft); setFlash(undefined) }
                      }}
                      onCancelDelete={() => { setConfirming(undefined) }}
                    />
                  ))}
                </div>}
        </section>
        {editor === undefined ? null : (
          <section className="sec dsm-xdpool-route-edit-section" ref={editorRef}>
            <div className="sec-head">
              <h3 className="sec-title">{editor.original === undefined ? (t?.('route.newChain') ?? 'New chain') : (t?.('route.editChain') ?? 'Edit chain')}</h3>
              <span className="sec-n num">
                {t?.('route.rosterCount', { count: candidates.length }) ?? `${candidates.length} available models`}
              </span>
            </div>
            <ChainEditor
              key={editorKey}
              draft={editor.draft}
              roster={roster}
              busy={saving}
              message={flash?.text}
              candidateById={candidateById}
              t={t}
              onChange={changes => { setEditor(previous => previous === undefined ? previous : { ...previous, draft: { ...previous.draft, ...changes } }) }}
              onSubmit={() => { void submitEditor() }}
              onCancel={() => { setEditor(undefined); setFlash(undefined) }}
            />
          </section>
        )}
      </div>
    </main>
  )
}

export function routeChannelRuns(draft: ChainDraft): Array<{ owner: string; count: number }> {
  const owners = new Map(draft.platforms.flatMap(platform =>
    platform.models.map(model => [flattenMember(platform.owner, model), platform.owner] as const),
  ))
  const runs: Array<{ owner: string; count: number }> = []
  for (const model of draft.flat) {
    const owner = owners.get(model) ?? channelMemberOf(model)?.channel
      ?? (model.includes('/') ? model.slice(0, model.indexOf('/')) : 'workbuddy')
    const tail = runs.at(-1)
    if (tail?.owner === owner) tail.count += 1
    else runs.push({ owner, count: 1 })
  }
  return runs
}

function ChannelMark({ owner, name }: { owner: string; name: string }) {
  const channelId = owner === 'workbuddy' ? 'buddy' : owner === 'xdpool-global' ? 'workbuddy' : owner
  const channel = REGISTERED_CHANNELS.find(entry => entry.id === channelId)
  return <BrandTile size={16} glyph="chat" accent={channel?.accent ?? 'var(--accent)'}
    icon={channelIcon(channelId)} initials={channelInitials(name)} />
}

export function ChainRow({
  draft,
  editable,
  busy,
  confirming,
  candidateById,
  t,
  onEdit,
  onDelete,
  onCancelDelete,
}: {
  draft: ChainDraft
  editable: boolean
  busy: boolean
  confirming: boolean
  candidateById: ReadonlyMap<string, PoolWebComboCandidate>
  t?: Translate | undefined
  onEdit: () => void
  onDelete: () => void
  onCancelDelete: () => void
}) {
  const flat = draft.flat
  const missing = flat.filter(model => candidateById.has(model) === false)
  const window = draftContextWindow(flat, candidateById)
  const windowText = window === undefined ? '—' : compact(window)
  const channels = routeChannelRuns(draft)
  const strategy = draft.strategy === 'round-robin' ? t?.('route.balanceShort') ?? 'Balanced' : t?.('route.fallbackShort') ?? 'Fallback'
  return (
    <div className="dsm-xdpool-route-row" role="row" data-editing={editable ? 'true' : undefined}>
      <div className="dsm-xdpool-route-identity" role="cell">
        <strong title={draft.id}>{draft.name}</strong>
        <span>{strategy} · {t?.('route.memberCount', { count: flat.length }) ?? `${flat.length} member(s)`}</span>
        {missing.length === 0 ? null : (
          <span className="dsm-xdpool-route-unavailable" title={t?.('route.missing', { models: missing.join(', ') }) ?? missing.join(', ')}>
            {t?.('route.missingCount', { count: missing.length }) ?? `${missing.length} unavailable`}
          </span>
        )}
      </div>
      <div className="dsm-xdpool-route-sequence" role="cell">
        {channels.length === 0 ? <span className="note">{t?.('route.noMembers') ?? 'Add members.'}</span> : (
          <ol>
            {channels.map(({ owner, count }, index) => {
              const name = ownerName(owner, t)
              return (
                <li key={`${owner}-${index}`}>
                  {index === 0 ? null : <span aria-hidden="true">→</span>}
                  <ChannelMark owner={owner} name={name} />
                  <span>{name}</span>
                  {count > 1 ? <small>×{count}</small> : null}
                </li>
              )
            })}
          </ol>
        )}
      </div>
      <div className="dsm-xdpool-route-capacity" role="cell" title={t?.('route.contextHint')}>
        <span className="dsm-xdpool-route-capacity-label">{t?.('route.contextTitle') ?? 'Context'}</span>
        <span className="num" aria-label={t?.('route.contextWindow', { tokens: windowText }) ?? `Context ${windowText}`}>{windowText}</span>
      </div>
      <div className="dsm-xdpool-route-state" role="cell">
        <span className="pill" data-tone={draft.enabled ? 'ok' : undefined}>
          {draft.enabled ? (t?.('route.enabled') ?? 'Enabled') : (t?.('route.chainDisabled') ?? 'Disabled')}
        </span>
      </div>
      <div className="dsm-xdpool-route-actions" role="cell">
        {confirming
          ? <button type="button" className="btn" disabled={busy} onClick={onCancelDelete}>{t?.('route.cancel') ?? 'Cancel'}</button>
          : <button type="button" className="btn" disabled={busy} onClick={onEdit}>
              {editable ? (t?.('route.editOpen') ?? 'Editing') : (t?.('route.edit') ?? 'Edit')}
            </button>}
        <button type="button" className="btn btn-danger" disabled={busy} onClick={onDelete}>
          {confirming ? (t?.('route.confirmDelete') ?? 'Confirm deletion') : (t?.('route.delete') ?? 'Delete')}
        </button>
      </div>
    </div>
  )
}
/**
 * A readable name for one platform.
 *
 * `workbuddy` is this plugin's own pool lane, so it gets the product name the cards
 * use. Every other owner IS a provider id, and it is printed as-is: the aggregate
 * page, the model picker and this page then show one spelling for one channel, and
 * inventing a second one here would make the same vendor look like two.
 */
function ownerName(owner: string, t?: Translate | undefined): string {
  if (owner === 'workbuddy') return t?.('route.ownerPool') ?? 'WorkBuddy 国内版'
  if (owner === 'xdpool-global') return t?.('route.ownerGlobal') ?? 'WorkBuddy 国际版'
  return REGISTERED_CHANNELS.find(channel => channel.id === owner)?.name ?? owner
}
/**
 * The model id WITHOUT its provider prefix.
 *
 * A candidate's id is the composite the picker and the aggregate catalog use
 * (`provider/model`), while a platform group stores bare ids — the owner sits in the
 * field beside them, so carrying the prefix in both would let the two disagree. A
 * pool candidate's id is already bare (`hy3`), which is why this checks the prefix
 * instead of always slicing.
 */
function bareModelOf(candidate: PoolWebComboCandidate): string {
  const prefix = `${candidate.owner}/`
  return candidate.id.startsWith(prefix) ? candidate.id.slice(prefix.length) : candidate.id
}
/**
 * The editor for exactly one chain — TWO LEVELS, like the router walks it.
 *
 * Platform order first, then model order inside each platform. That is the
 * documented fallback semantics ("same platform: try the next model; platform
 * exhausted: the next platform"), and it is the shape a reader thinks in. The
 * previous editor was a single flat list of model ids, which could express the same
 * sequence but could not SHOW the grouping — so moving "all of WorkBuddy's models
 * together" meant clicking one at a time and hoping none was missed, and the
 * platform boundaries had to be re-derived by eye from the ids.
 *
 * Each platform card carries its own controls (up / down / remove, and the same for
 * every model inside it), which is why the pickers are local state: a chain can have
 * a dozen platforms open at once and one shared "picked" slot would make selecting a
 * model in one card silently change what another card was about to add.
 */
function ChainEditor({
  draft,
  roster,
  busy,
  message,
  candidateById,
  t,
  onChange,
  onSubmit,
  onCancel,
}: {
  draft: ChainDraft
  roster: readonly PoolWebComboCandidate[]
  busy: boolean
  message?: string | undefined
  candidateById: Map<string, PoolWebComboCandidate>
  t?: Translate | undefined
  onChange: (changes: Partial<ChainDraft>) => void
  onSubmit: () => void
  onCancel: () => void
}) {
  /**
   * One pending selection per platform, keyed by owner, plus one for the
   * "add platform" row. Local because it is transient editor state: it must not
   * travel into the draft, or an unsaved picker value would be saved as part of the
   * chain and reappear on the next open.
   */
  const [pickByLane, setPickByLane] = useState<Record<string, string>>({})
  const [pickLane, setPickLane] = useState('')

  /** Owners already in the chain — a platform appears at most once. */
  const used = draft.platforms.map(platform => platform.owner)
  /**
   * Platforms still available to add, with how many models each could offer.
   *
   * Counted from the roster so the dropdown says what it is worth adding: an empty
   * platform would produce a card with nothing to put in it.
   */
  const addable = useMemo(() => {
    const counts = new Map<string, number>()
    for (const candidate of roster) {
      if (used.includes(candidate.owner)) continue
      counts.set(candidate.owner, (counts.get(candidate.owner) ?? 0) + 1)
    }
    return [...counts.entries()].map(([owner, count]) => ({ owner, count }))
  }, [roster, used.join('\u0000')])

  /**
   * Apply one platform edit and RECOMPUTE `flat` from the new structure.
   *
   * Every path that changes the platform shape goes through here, so `flat` is only
   * ever re-derived as the direct result of a user action — never on render. That is
   * the difference between "the editor reorders what I asked it to" and "saving an
   * untouched chain silently rewrote my fallback order".
   */
  const commit = (platforms: ChainDraft['platforms']): void => {
    onChange({ platforms, flat: flattenDraft(platforms) })
  }
  const patchLane = (index: number, update: { models?: string[]; owner?: string }): void => {
    commit(draft.platforms.map((platform, at) => (at === index ? { ...platform, ...update } : platform)))
  }
  const moveLane = (index: number, delta: number): void => {
    const next = [...draft.platforms]
    const target = index + delta
    if (target < 0 || target >= next.length) return
    const [moved] = next.splice(index, 1)
    if (moved === undefined) return
    next.splice(target, 0, moved)
    commit(next)
  }
  const dropLane = (index: number): void => {
    commit(draft.platforms.filter((_, at) => at !== index))
  }
  /** Models of one owner that are not in this platform's group yet. */
  const candidatesFor = (owner: string, group: { models: readonly string[] }): readonly PoolWebComboCandidate[] =>
    roster.filter(candidate => candidate.owner === owner && !group.models.includes(bareModelOf(candidate)))

  const window = draftContextWindow(draft.flat, candidateById)
  const windowText = window === undefined ? '—' : compact(window)
  return (
    <form className="dsm-xdpool-route-form" onSubmit={event => { event.preventDefault(); onSubmit() }}>
      <fieldset className="dsm-xdpool-rt-editor" disabled={busy}>
        <div className="dsm-xdpool-rt-editorhead">
          <span className="pill" title={t?.('route.contextHint')}>
            {t?.('route.contextPreview', { tokens: windowText }) ?? `Context preview ${windowText} (save to apply)`}
          </span>
          <div className="dsm-xdpool-route-switch">
            <button
              type="button"
              role="switch"
              className="sw"
              aria-checked={draft.enabled}
              aria-label={t?.('route.enabled') ?? 'Enabled'}
              onClick={() => { onChange({ enabled: !draft.enabled }) }}
            />
            <span>{draft.enabled ? (t?.('route.enabled') ?? 'Enabled') : (t?.('route.chainDisabled') ?? 'Disabled')}</span>
          </div>
        </div>
        <div className="dsm-xdpool-rt-fields">
          <label className="dsm-xdpool-rt-field">
            <span>{t?.('route.chainName') ?? 'Chain name'}</span>
            <input
              type="text"
              value={draft.name}
              placeholder={t?.('route.chainNamePlaceholder') ?? ''}
              onChange={event => { onChange({ name: event.target.value }) }}
            />
          </label>
          <label className="dsm-xdpool-rt-field">
            <span>{t?.('route.strategy') ?? 'Strategy'}</span>
            <select
              value={draft.strategy}
              onChange={event => { onChange({ strategy: event.target.value === 'round-robin' ? 'round-robin' : 'fallback' }) }}
            >
              <option value="fallback">{t?.('route.strategyFallback') ?? 'Fallback'}</option>
              <option value="round-robin">{t?.('route.strategyRoundRobin') ?? 'Round robin'}</option>
            </select>
          </label>
        </div>
        <p className="dsm-xdpool-rt-hint">{draft.strategy === 'round-robin'
          ? (t?.('route.stickyHint') ?? '')
          : (t?.('route.fallbackHint') ?? 'Each request starts from the first available member.')}</p>

        <p className="dsm-xdpool-rt-hint">{draft.strategy === 'round-robin'
          ? (t?.('route.platformOrderLru') ?? 'Platform order breaks ties between equally unused routes')
          : (t?.('route.platformOrder') ?? 'Platform order (higher is tried first)')}</p>
        {draft.platforms.length === 0
          ? <p className="dsm-xdpool-rt-warn">{t?.('route.noMembers') ?? 'Add at least one member.'}</p>
          : <div className="dsm-xdpool-rt-laneboxes">
              {draft.platforms.map((platform, index) => {
                const group = { models: platform.models }
                const choices = candidatesFor(platform.owner, group)
                const picked = pickByLane[platform.owner] ?? ''
                return (
                  <div className="dsm-xdpool-rt-lanebox" key={`${platform.owner}-${index}`}>
                    <div className="dsm-xdpool-route-laneheader">
                      <div className="dsm-xdpool-rt-lanebox-head">
                        <span className="dsm-xdpool-rt-ord">{index + 1}</span>
                        <ChannelMark owner={platform.owner} name={ownerName(platform.owner, t)} />
                        <span className="dsm-xdpool-rt-lanebox-name" title={platform.owner}>{ownerName(platform.owner, t)}</span>
                      </div>
                      <div className="dsm-xdpool-rt-laneacts">
                        <button type="button" className="dsm-xdpool-rt-drop" disabled={index === 0} onClick={() => { moveLane(index, -1) }}>
                          {t?.('route.moveUp') ?? 'Up'}
                        </button>
                        <button type="button" className="dsm-xdpool-rt-drop" disabled={index === draft.platforms.length - 1} onClick={() => { moveLane(index, 1) }}>
                          {t?.('route.moveDown') ?? 'Down'}
                        </button>
                        <button type="button" className="dsm-xdpool-rt-drop" onClick={() => { dropLane(index) }}>
                          {t?.('route.removePlatform') ?? 'Remove'}
                        </button>
                      </div>
                    </div>
                    {platform.models.length === 0
                      ? <p className="dsm-xdpool-rt-hint">{t?.('route.platformNoModels') ?? 'No model added to this platform yet.'}</p>
                      : <ol className="dsm-xdpool-rt-members">
                          {platform.models.map((model, modelIndex) => {
                            const fullId = flattenMember(platform.owner, model)
                            const candidate = candidateById.get(fullId)
                            return (
                              <li className="dsm-xdpool-rt-member" key={`${model}-${modelIndex}`}>
                                <span className="dsm-xdpool-rt-ord">{modelIndex + 1}</span>
                                <span className="dsm-xdpool-rt-mid" title={fullId}>{model}</span>
                                {candidate === undefined
                                  ? <span className="dsm-xdpool-agg-tag dsm-xdpool-rt-mtag" data-tone="busy">
                                      {t?.('route.unusable') ?? 'Unavailable'}
                                    </span>
                                  : <span className="dsm-xdpool-agg-tag dsm-xdpool-rt-mtag" data-tone="ok">
                                      {compact(candidate.contextWindow)}
                                    </span>}
                                <button
                                  type="button"
                                  className="dsm-xdpool-rt-drop"
                                  disabled={modelIndex === 0}
                                  onClick={() => {
                                    const next = [...platform.models]
                                    const [moved] = next.splice(modelIndex, 1)
                                    if (moved === undefined) return
                                    next.splice(modelIndex - 1, 0, moved)
                                    patchLane(index, { models: next })
                                  }}
                                >
                                  {t?.('route.moveUp') ?? 'Up'}
                                </button>
                                <button
                                  type="button"
                                  className="dsm-xdpool-rt-drop"
                                  disabled={modelIndex === platform.models.length - 1}
                                  onClick={() => {
                                    const next = [...platform.models]
                                    const [moved] = next.splice(modelIndex, 1)
                                    if (moved === undefined) return
                                    next.splice(modelIndex + 1, 0, moved)
                                    patchLane(index, { models: next })
                                  }}
                                >
                                  {t?.('route.moveDown') ?? 'Down'}
                                </button>
                                <button
                                  type="button"
                                  className="dsm-xdpool-rt-drop"
                                  onClick={() => { patchLane(index, { models: platform.models.filter(entry => entry !== model) }) }}
                                >
                                  {t?.('route.removeMember') ?? 'Remove'}
                                </button>
                              </li>
                            )
                          })}
                        </ol>}
                    {/* One picker per platform, and it lists only THAT platform's
                        models — the grouping is now structural, so a grouped
                        dropdown would repeat what the card already says. */}
                    {choices.length === 0
                      ? null
                      : <div className="dsm-xdpool-rt-addrow">
                          <select
                            className="dsm-xdpool-rt-pick"
                            value={picked}
                            disabled={busy}
                            onChange={event => { setPickByLane(prev => ({ ...prev, [platform.owner]: event.target.value })) }}
                          >
                            <option value="">{t?.('route.pickModel') ?? 'Pick a model…'}</option>
                            {choices.map(choice => (
                              <option key={choice.id} value={bareModelOf(choice)}>{choice.name} — {bareModelOf(choice)}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="dsm-btn dsm-btn-outline"
                            disabled={busy || picked === ''}
                            onClick={() => {
                              if (picked === '' || platform.models.includes(picked)) return
                              patchLane(index, { models: [...platform.models, picked] })
                              setPickByLane(prev => ({ ...prev, [platform.owner]: '' }))
                            }}
                          >
                            {t?.('route.addModel') ?? 'Add model'}
                          </button>
                        </div>}
                  </div>
                )
              })}
            </div>}

        {addable.length === 0
          ? null
          : <div className="dsm-xdpool-rt-addrow">
              <select
                className="dsm-xdpool-rt-pick"
                value={pickLane}
                disabled={busy}
                onChange={event => { setPickLane(event.target.value) }}
              >
                <option value="">{t?.('route.pickPlatform') ?? 'Pick a platform…'}</option>
                {addable.map(entry => (
                  <option key={entry.owner} value={entry.owner}>
                    {ownerName(entry.owner, t)}（{entry.count}）
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="dsm-btn dsm-btn-outline"
                disabled={busy || pickLane === ''}
                onClick={() => {
                  if (pickLane === '' || used.includes(pickLane)) return
                  commit([...draft.platforms, { owner: pickLane, models: [] }])
                  setPickLane('')
                }}
              >
                {t?.('route.addPlatform') ?? 'Add platform'}
              </button>
            </div>}
      </fieldset>
      <div className="dsm-xdpool-route-form-actions">
        {message === undefined ? null : <span className="dsm-xdpool-panel-error" role="alert">{message}</span>}
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          {t?.('route.cancel') ?? 'Cancel'}
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy || draft.name.trim() === '' || draft.flat.length === 0}>
          {busy ? (t?.('route.saving') ?? 'Saving…') : (t?.('route.saveChain') ?? 'Save chain')}
        </button>
      </div>
    </form>
  )
}
