/**
 * 玻尔·科学空间 (Bohrium) protocol constants and model shapes.
 *
 * The channel talks to Bohrium's official OpenAPI with an AccessKey the user
 * creates in the portal (`bohrium.com/settings/account`). No desktop client
 * needs to be running: `open.bohrium.com` accepts the key directly, and DeepSeek
 * models are the model options published by the platform's own `crayfish`
 * agent.
 *
 * Everything below was read off that API, not guessed:
 *
 *   - `GET /openapi/v4/shrimp/chat/entities/agent/<id>/options` lists the
 *     agent's `modelSelectionOptions`; for `crayfish` these are
 *     `1` = deepseek-V4-pro and `2` = deepseek-V4-flash.
 *   - `GET /openapi/v4/shrimp/context/models` gives the context window for a
 *     model id (e.g. `custom/deepseek-v4-flash` = 1,000,000).
 *   - `GET /openapi/v4/coding-plan/overview` reports the photon balance.
 *
 * @module dsh-xdpool/bohrium-protocol
 */

/** The provider id both the picker and the channel card group by. */
export const BOHRIUM_PROVIDER_ID = 'bohrium'

/** The display name the picker shows. */
export const BOHRIUM_PROVIDER_NAME = '玻尔·科学空间'

/** The public web origin. */
export const BOHRIUM_WEB = 'https://www.bohrium.com'

/** Where a portal AccessKey is created and read. */
export const BOHRIUM_KEYS_PAGE = 'https://www.bohrium.com/settings/account'

/** The official OpenAPI origin. */
export const BOHRIUM_OPENAPI_ORIGIN = 'https://open.bohrium.com'

/** The platform agent whose published options are the DeepSeek models. */
export const BOHRIUM_DEEPSEEK_AGENT = 'crayfish'

/** The unit the account balance is printed in. */
export const BOHRIUM_CREDIT_UNIT = 'photons'

/** The unit's user-facing Chinese label. */
export function bohriumCreditUnitLabel(): string {
  return '光子'
}

/** One stored AccessKey. */
export interface BohriumCredential {
  /** The 32-character AccessKey. */
  accessKey: string
  /** A display name, when the account endpoint reported one. */
  nickname?: string
  /** The Bohrium user id the key belongs to. */
  userId?: string
  /** The Bohrium organisation id. */
  orgId?: string
}

/** One model the channel offers. */
export interface BohriumModel {
  /** The picker id: a slug of the vendor's model name, e.g. `deepseek-v4-flash`. */
  id: string
  /** The vendor's model name, e.g. `deepseek-V4-flash`. */
  name: string
  /** Optional detail. */
  description?: string
  /** The context window, from the vendor's model context table. */
  contextWindow: number
  /** Accepted input modalities. */
  input: readonly ('text' | 'image')[]
  /** The agent's own model option id, which the chat request sends. */
  optionId: string
  /** Stable order for the picker. */
  sortOrder: number
}

/** The selector label the picker shows. */
export function bohriumModelDisplayName(model: BohriumModel): string {
  return model.name
}

/** The default context window when the vendor publishes none for a model. */
export const BOHRIUM_DEFAULT_CONTEXT = 128_000

/** The default output ceiling when the vendor publishes none. */
export const BOHRIUM_DEFAULT_MAX_OUTPUT = 32_000
