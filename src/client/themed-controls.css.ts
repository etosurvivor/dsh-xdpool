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
.app .dsm-xdpool-themed-controls .dsm-xdpool-rt-row,
.app .dsm-xdpool-themed-controls .dsm-xdpool-rt-editor {
  background: var(--surface);
  border-color: var(--line-2);
  box-shadow: none;
}
.app .dsm-xdpool-themed-controls .dsm-xdpool-rt-row:hover {
  transform: none;
  border-color: var(--accent-line);
  box-shadow: none;
}
.app .dsm-xdpool-themed-controls .dsm-xdpool-rt-fields {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
}
.app .dsm-xdpool-themed-controls input[type="checkbox"] { accent-color: var(--accent); }
.app .dsm-xdpool-themed-controls .dsm-xdpool-rt-lanebox {
  background: var(--surface-2);
  border-color: var(--line-2);
}
.app .dsm-xdpool-themed-controls .dsm-xdpool-rt-pick,
.app .dsm-xdpool-themed-controls .dsm-xdpool-rt-field select {
  min-height: 32px;
}
`
