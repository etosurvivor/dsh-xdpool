/** Keep the retained WorkBuddy and route controls in the plugin's selected colour scheme. */
export const THEMED_CONTROLS_CSS = `
.app .dsm-xdpool-themed-controls {
  --dsw-alias-bg-layer-1: var(--bg);
  --dsw-alias-bg-layer-2: var(--surface);
  --dsw-alias-bg-layer-3: var(--surface-2);
  --dsw-alias-label-primary: var(--text);
  --dsw-alias-label-secondary: var(--muted);
  --dsw-alias-label-tertiary: var(--faint);
  --dsw-alias-label-dimmed: var(--faint);
  --dsw-alias-border-l1: var(--line);
  --dsw-alias-border-l2: var(--line-2);
  --dsw-alias-brand-primary: var(--accent);
  --dsw-alias-state-business-primary: var(--accent);
  --dsw-alias-state-success-primary: var(--ok);
  --dsw-alias-state-warning-primary: var(--warn);
  --dsw-alias-state-error-primary: var(--danger);
  color: var(--text);
  min-width: 0;
}
.app .dsm-xdpool-themed-controls .dsm-btn {
  appearance: none;
  border: 1px solid var(--line-2);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  min-height: 32px;
  padding: 5px 10px;
  font: inherit;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
}
.app .dsm-xdpool-themed-controls .dsm-btn:hover:not(:disabled) {
  background: var(--surface-2);
  border-color: var(--accent-line);
}
.app .dsm-xdpool-themed-controls .dsm-btn-primary {
  background: var(--accent);
  color: var(--accent-ink);
  border-color: var(--accent);
}
.app .dsm-xdpool-themed-controls .dsm-btn-primary:hover:not(:disabled) {
  background: var(--accent-strong, var(--accent));
}
.app .dsm-xdpool-themed-controls .dsm-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.app .dsm-xdpool-themed-controls .dsm-btn:disabled {
  opacity: .48;
  cursor: default;
}
/* WorkBuddy uses the channel page's layout and keeps its own account controls. */
.app .dsm-xdpool-workbuddy-detail .mhead-title { align-items: center; }
.app .dsm-xdpool-workbuddy-detail .mhead-title .ch-logo {
  flex-shrink: 0;
}
.app .dsm-xdpool-workbuddy-detail .sec-title { margin: 0; }
.app .dsm-xdpool-workbuddy-detail .policy-v,
.app .dsm-xdpool-workbuddy-detail .seg,
.app .dsm-xdpool-workbuddy-detail .acct-more {
  flex-wrap: wrap;
}
.app .dsm-xdpool-workbuddy-detail .accts {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr));
  align-items: start;
}
.app .dsm-xdpool-workbuddy-detail .acct[data-serving="true"] {
  border-color: var(--accent-line);
}
.app .dsm-xdpool-workbuddy-detail .acct[data-off="true"] { opacity: .65; }
.app .dsm-xdpool-workbuddy-detail .acct-total {
  flex-wrap: wrap;
}
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-checkin {
  flex-wrap: wrap;
}
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-workbuddy-account-detail[open] {
  display: flex;
  flex-direction: column;
  gap: var(--s2);
}
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-workbuddy-account-detail[open] > summary {
  align-self: flex-start;
  margin: 0;
}
.app .dsm-xdpool-workbuddy-models {
  max-height: 28rem;
  overflow-y: auto;
}
.app .dsm-xdpool-workbuddy-model .model-side { flex-wrap: wrap; }
.app .dsm-xdpool-workbuddy-model .model-mult { overflow-wrap: anywhere; }
.app .dsm-xdpool-workbuddy-model > .dsm-xdpool-mfacts {
  grid-column: 2 / -1;
}
.app .dsm-xdpool-workbuddy-model[data-off="true"] .ctx-select {
  opacity: 1;
  pointer-events: auto;
}
.app .dsm-xdpool-routing { container: xd-routing / inline-size; }
.app.app-wide[data-w="wide"] .dsm-xdpool-routing { grid-column: 2 / -1; }
.app .dsm-xdpool-routing .sec-title { margin: 0; }
.dsm-xdpool-route-table {
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  background: var(--surface);
  overflow: hidden;
}
.dsm-xdpool-route-row {
  display: grid;
  grid-template-columns: minmax(8rem, 1fr) minmax(0, 2.1fr) minmax(5rem, .5fr) 4.25rem 8.5rem;
  gap: var(--s3);
  align-items: center;
  padding: var(--s3);
}
.dsm-xdpool-route-row + .dsm-xdpool-route-row { border-top: 1px solid var(--line); }
.dsm-xdpool-route-row[data-editing="true"], .dsm-xdpool-route-heading {
  background: var(--surface-2);
}
.dsm-xdpool-route-heading { color: var(--muted); font-size: var(--fs-xs); }
.dsm-xdpool-route-heading > :last-child { text-align: end; }
.dsm-xdpool-route-identity { display: grid; gap: 3px; min-width: 0; }
.dsm-xdpool-route-identity strong { font-weight: 650; overflow-wrap: anywhere; }
.dsm-xdpool-route-identity > span { color: var(--muted); font-size: var(--fs-xs); }
.dsm-xdpool-route-identity .dsm-xdpool-route-unavailable { color: var(--warn); }
.dsm-xdpool-route-sequence { min-width: 0; }
.dsm-xdpool-route-sequence ol {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.dsm-xdpool-route-sequence li {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: var(--fs-xs);
  overflow-wrap: anywhere;
}
.dsm-xdpool-route-sequence small { color: var(--faint); }
.dsm-xdpool-route-capacity { font-size: var(--fs-sm); }
.dsm-xdpool-route-capacity-label { display: none; }
.dsm-xdpool-route-state { min-width: 0; }
.dsm-xdpool-route-actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--s1);
}
.dsm-xdpool-route-actions .btn { padding-inline: 7px; }
.dsm-xdpool-route-edit-section { scroll-margin-top: var(--s3); }
.dsm-xdpool-route-form { min-width: 0; }
.app .dsm-xdpool-routing .dsm-xdpool-rt-editor {
  min-inline-size: 0;
  margin: 0;
  box-shadow: none;
  border-color: var(--line);
  background: var(--surface);
}
.app .dsm-xdpool-routing .dsm-xdpool-rt-fields {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
}
.app .dsm-xdpool-routing .dsm-xdpool-rt-lanebox {
  background: var(--surface-2);
  border-color: var(--line-2);
}
.app .dsm-xdpool-routing .dsm-xdpool-rt-member { flex-wrap: wrap; }
.app .dsm-xdpool-routing .dsm-xdpool-rt-mid { flex-basis: 140px; }
.app .dsm-xdpool-routing .dsm-xdpool-rt-pick,
.app .dsm-xdpool-routing .dsm-xdpool-rt-field select {
  min-height: 32px;
}
.dsm-xdpool-route-laneheader, .dsm-xdpool-route-switch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s2);
}
.dsm-xdpool-route-laneheader { justify-content: space-between; }
.dsm-xdpool-route-form-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--s2);
  position: sticky;
  bottom: 0;
  z-index: 2;
  padding: var(--s2) 0;
  background: var(--bg);
}
@container xd-routing (max-width: 650px) {
  .dsm-xdpool-route-row {
    grid-template-columns: minmax(0, 1fr) auto auto;
    gap: var(--s2);
  }
  .dsm-xdpool-route-heading { display: none; }
  .dsm-xdpool-route-identity { grid-row: 1; grid-column: 1; }
  .dsm-xdpool-route-capacity { grid-row: 1; grid-column: 2; }
  .dsm-xdpool-route-state { grid-row: 1; grid-column: 3; }
  .dsm-xdpool-route-capacity-label { display: block; font-size: var(--fs-xs); color: var(--muted); }
  .dsm-xdpool-route-sequence, .dsm-xdpool-route-actions { grid-column: 1 / -1; }
}
`
