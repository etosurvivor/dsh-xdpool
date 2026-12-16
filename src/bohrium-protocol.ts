/**
 * 玻尔·科学空间 protocol constants and the live catalogue normaliser.
 *
 * The desktop client talks to the same public sigma-search gateway this module
 * addresses; everything here was read off that client and the live API, not
 * guessed. The session is the client's own login state (see
 * `bohrium-local-session.ts`), and models are billed in 光子.
 *
 * @module dsh-xdpool/bohrium-protocol
 */

/** The provider id both the picker and the channel card group by. */
export const BOHRIUM_PROVIDER_ID = 'bohrium'

/** The display name the picker shows. */
export const BOHRIUM_PROVIDER_NAME = '玻尔·科学空间'

/** The public web origin. */
export const BOHRIUM_WEB = 'https://www.bohrium.com'

/** The label this client build selects; the desktop client's brain is `shrimp-brain-v2`. */
export const BOHRIUM_MODEL_TAG = 'shrimp-brain-v2'

/** The live model catalogue. */
export const BOHRIUM_MODELS_PATH = `/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=${BOHRIUM_MODEL_TAG}`

/** The OpenAI-shaped chat endpoint. */
export const BOHRIUM_CHAT_PATH = `/bohrapi/v1/sigma-search/api/v1/scix/llm/chat/completions?tag=${BOHRIUM_MODEL_TAG}`

/** Photon quota and membership, the same two reads the client's account page makes. */
export const BOHRIUM_QUOTA_PATH = '/platform-gateway/v1/benefits/quota/info'
export const BOHRIUM_MEMBERSHIP_PATH = '/platform-gateway/v1/membership/info'

/** One model the gateway publishes, after filtering for the client's own picker. */
export interface BohriumModel {
  id: string
  name: string
  description?: string
  contextWindow: number
  maxOutputTokens?: number
  input: readonly ('text' | 'image')[]
  efforts: readonly string[]
  defaultEffort?: string
  multiplier?: number
  sortOrder: number
}

/**
 * The selector name, with the photon multiplier appended when the vendor
 * publishes one.
 *
 * The channel card already parses `Name · x0.11` into a separate rate badge,
 * and the pack's own channel listings spell their rates the same way — so a
 * Bohrium model reads like every other channel's paid row instead of hiding a
 * multiplier the user is billed by.
 */
export function bohriumModelDisplayName(model: BohriumModel): string {
  return model.multiplier === undefined ? model.name : `${model.name} · x${String(model.multiplier)}`
}

/** The wire model as the client publishes it. */
interface RawBohriumModel {
  id?: unknown
  name?: unknown
  api?: unknown
  hidden?: unknown
  context_window?: unknown
  max_output_tokens?: unknown
  input?: unknown
  reasoning_efforts?: unknown
  reasoning_effort?: unknown
  presentation?: unknown
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Filter the catalogue down to what the desktop client's own selector shows.
 *
 * A row qualifies when it is not `hidden`, its presentation says `visible`, and
 * it speaks `chat_completions`. Hidden purpose rows (`standard`, `title`,
 * `summary`, `app-audit-*`, `vision`) stay out so the picker offers exactly the
 * models a user can choose in the client.
 */
export function normalizeBohriumModels(body: unknown): readonly BohriumModel[] {
  if (body === null || typeof body !== 'object') return []
  const rows = (body as { data?: unknown }).data
  if (!Array.isArray(rows)) return []
  const models: BohriumModel[] = []
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') continue
    const row = raw as RawBohriumModel
    if (row.hidden === true) continue
    const id = stringValue(row.id)
    if (id === undefined) continue
    const api = stringValue(row.api)
    if (api !== undefined && api !== 'chat_completions') continue
    const presentation = row.presentation !== null && typeof row.presentation === 'object'
      ? row.presentation as Record<string, unknown>
      : {}
    if (presentation['visible'] !== true) continue
    const displayName = stringValue(presentation['name']) ?? stringValue(row.name) ?? id
    const badge = stringValue(presentation['badge'])
    const detail = stringValue(presentation['description'])
    const description = [badge, detail].filter((part): part is string => part !== undefined).join(' · ')
    const inputs = Array.isArray(row.input)
      ? [...new Set(row.input.filter((value): value is 'text' | 'image' => value === 'text' || value === 'image'))]
      : []
    const efforts = Array.isArray(row.reasoning_efforts)
      ? [...new Set(row.reasoning_efforts.filter((value): value is string =>
        typeof value === 'string' && value !== ''))]
      : []
    const defaultEffort = stringValue(row.reasoning_effort)
    const multiplier = presentation['usageMultiplier']
    const sortOrder = presentation['sortOrder']
    const maxOutputTokens = finiteNumber(row.max_output_tokens)
    models.push({
      id,
      name: displayName,
      ...(description === '' ? {} : { description }),
      contextWindow: finiteNumber(row.context_window) ?? 128_000,
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      input: inputs.length > 0 ? inputs : ['text'],
      efforts,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(typeof multiplier === 'number' && Number.isFinite(multiplier) ? { multiplier } : {}),
      sortOrder: typeof sortOrder === 'number' && Number.isFinite(sortOrder) ? sortOrder : 1000,
    })
  }
  // Respect the vendor's selector order; the upstream array order is not sorted.
  models.sort((left, right) =>
    left.sortOrder - right.sortOrder || left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
  return models
}

/** The unit the account balance is printed in. */
export const BOHRIUM_CREDIT_UNIT = 'photons'

/** The unit's user-facing Chinese/English labels. */
export function bohriumCreditUnitLabel(): string {
  return '光子'
}
