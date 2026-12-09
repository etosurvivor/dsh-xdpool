/**
 * The `quotaIndicator` switch and pure visual-state helpers for the native
 * composer quota indicator (`CreditDot`).
 *
 * Kept JSX-free so both tsconfigs (host + client) and unit tests can import it
 * directly without a browser DOM.
 *
 * The default is ON (fail-open): an unpopulated settings mirror or a locked-down
 * host keeps the existing experience intact; only the literal `false` hides the
 * indicator and unmounts its polling component.
 */

/** Settings field the switch writes (declared in the plugin Config schema). */
export const QUOTA_INDICATOR_FIELD = 'quotaIndicator'

/** The slice of the settings scope this module reads. */
interface QuotaIndicatorScope {
  getSnapshot(): { value?: unknown }
}

/**
 * Whether the native quota indicator near the model selector should be shown.
 *
 * Never throws: a locked-down host degrades to showing the indicator rather
 * than silently hiding it.
 */
export function readQuotaIndicator(scope: QuotaIndicatorScope | undefined): boolean {
  if (scope === undefined) return true
  try {
    const value = scope.getSnapshot().value
    if (value === null || typeof value !== 'object') return true
    return (value as Record<string, unknown>)[QUOTA_INDICATOR_FIELD] !== false
  } catch {
    return true
  }
}
