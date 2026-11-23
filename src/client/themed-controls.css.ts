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
/* The right-hand pane already provides the surface and spacing. */
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-region {
  gap: 8px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  overflow: visible;
  animation: none;
}
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-region::before { content: none; }
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-account { display: flex; flex-direction: column; min-width: 0; }
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-region-pane:not([hidden]) { display: grid; gap: 10px; }
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-account-head,
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-account-meta,
.app .dsm-xdpool-workbuddy-detail .dsm-xdpool-region-seg { flex-wrap: wrap; }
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
