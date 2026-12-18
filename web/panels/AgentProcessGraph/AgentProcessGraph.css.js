export default `
:host {
  display: block;
  height: 100%;
  min-height: 0;
}

graph-explorer-shell,
canvas-graph {
  height: 100%;
}

graph-explorer-shell .graph-explorer-toolbar.apg-toolbar {
  flex-wrap: nowrap;
  justify-content: flex-start;
  align-items: center;
  scrollbar-width: thin;
}
graph-explorer-shell .apg-toolbar:has([data-field="presentation"]:not([hidden])) {
  flex-wrap: wrap;
  max-height: 94px;
  overflow: auto;
}
graph-explorer-shell:has(.apg-steps:not([hidden])) .apg-toolbar :is([data-action="fit"], .apg-layout-picker:last-child) { display: none; }
.apg-toolbar > * { flex-shrink: 0; }
.apg-toolbar > .graph-explorer-btn { min-width: 26px; }
.apg-toolbar > .apg-layout-picker { min-width: 92px; }
.apg-toolbar > .apg-layout-picker span { display: none; }
.apg-toolbar > .apg-layout-picker select { width: 100%; }
.apg-toolbar {
  min-width: 0;
  overflow-x: auto;
}
.apg-toolbar > select {
  min-width: 88px;
  max-width: 140px;
}
graph-explorer-shell .apg-steps:not([hidden]) {
  position: absolute;
  display: block;
  z-index: 2;
  inset: var(--steps-top, 82px) 0 38px;
  overflow: auto;
  pointer-events: auto;
  padding: 0 14px 14px;
  font: 13px/1.5 var(--sn-font);
  background: var(--sn-sys-surface);
  overflow-wrap: anywhere;
}
.apg-steps header {
  position: sticky;
  top: 0;
  padding: 10px 0;
  background: var(--sn-sys-surface);
  font-weight: 600;
  z-index: 1;
}
.apg-steps strong { display: block; color: #db9b3a; }
.apg-steps ol { margin: 8px 0 0 8px; padding: 0; list-style: none; }
.apg-steps li {
  position: relative;
  padding: 0 0 12px 18px;
  border-left: 2px solid var(--sn-sys-outline-variant, #6668);
  --dot: #8c98ad;
}
.apg-steps li::before {
  content: '';
  position: absolute;
  left: -6px;
  top: 5px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--dot);
}
.apg-steps li:is([data-status="error"],[data-status="failed"]) { --dot: #e46b61; }
.apg-steps li[data-status="completed"] { --dot: #39b381; }
.apg-steps li[data-status="running"] { --dot: #599bff; }
.apg-steps li:is([data-status="paused"],[data-status="recovery_detected"]) { --dot: #db9b3a; }
.apg-steps li[data-status="running"]::before { box-shadow: 0 0 0 4px #599bff40; }
.apg-steps b { margin-left: 8px; font-size: 11px; color: var(--dot); }
.apg-steps summary { cursor: pointer; }
.apg-steps details > div { padding: 6px; background: var(--sn-sys-surface-raised); }
.apg-steps small {
  display: block;
  color: var(--sn-sys-on-surface-dim);
  font-size: 11px;
}

.apg-layout-picker {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--sn-sys-on-surface-dim);
  font-family: var(--sn-font-mono);
  font-size: 10px;
  text-transform: uppercase;
}

.apg-layout-picker span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.apg-layout-picker select {
  width: 104px;
  max-width: 32vw;
  min-height: var(--sn-graph-explorer-button-min-height, 28px);
  padding: 3px 24px 3px 8px;
  border: 1px solid var(--sn-sys-outline);
  border-radius: var(--sn-graph-explorer-button-radius, 3px);
  background: var(--sn-sys-surface-raised);
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font);
  font-size: var(--sn-graph-explorer-button-size, 10px);
}

.apg-layout-picker select:focus-visible {
  outline: 2px solid var(--sn-sys-accent);
  outline-offset: 2px;
}

.apg-empty {
  position: absolute;
  inset: 48px 12px 44px;
  display: grid;
  place-content: center;
  gap: 8px;
  color: var(--sn-sys-on-surface-dim);
  font-family: var(--sn-font-mono);
  font-size: 11px;
  text-align: center;
  pointer-events: none;
}

.apg-empty .material-symbols-outlined {
  font-size: 22px;
  color: var(--sn-text-muted);
}

.apg-empty[hidden] {
  display: none;
}

.apg-map-summary {
  position: absolute;
  inset-block-start: 56px;
  inset-inline-end: 12px;
  display: grid;
  gap: 8px;
  inline-size: min(360px, calc(100% - 24px));
  max-block-size: calc(100% - 112px);
  overflow: auto;
  padding: 10px;
  border: 1px solid var(--sn-sys-outline);
  border-radius: var(--sn-node-radius, 6px);
  background: color-mix(in oklab, var(--sn-sys-surface-panel) 94%, transparent);
  box-shadow: var(--sn-shadow-sm);
  color: var(--sn-sys-on-surface);
  font-size: 11px;
}

.apg-map-summary[hidden] {
  display: none;
}

.apg-map-summary-head {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}

.apg-map-summary-metric {
  display: grid;
  gap: 2px;
  min-width: 0;
  padding: 6px;
  border: 1px solid var(--sn-border);
  border-radius: 4px;
  background: var(--sn-sys-surface-raised);
}

.apg-map-summary-metric strong,
.apg-map-summary-metric span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.apg-map-summary-metric strong {
  font-family: var(--sn-font-mono);
  font-size: 12px;
}

.apg-map-summary-metric span {
  color: var(--sn-sys-on-surface-dim);
  font-family: var(--sn-font-mono);
  font-size: 9px;
  text-transform: uppercase;
}

.apg-map-summary-error {
  padding: 6px 8px;
  border: 1px solid color-mix(in oklab, #d64545 56%, var(--sn-border));
  border-radius: 4px;
  background: color-mix(in oklab, #d64545 12%, var(--sn-sys-surface-panel));
  color: var(--sn-sys-on-surface);
}

.apg-map-summary-list {
  display: grid;
  gap: 4px;
}

.apg-map-summary-subagents {
  display: grid;
  gap: 4px;
}

.apg-map-summary-row {
  overflow: hidden;
  padding: 5px 6px;
  border-radius: 4px;
  background: var(--sn-surface-hover);
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font-mono);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.apg-map-summary-subagent {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
  overflow: hidden;
  padding: 5px 6px;
  border-radius: 4px;
  background: var(--sn-surface-hover);
}

.apg-map-summary-subagent-title,
.apg-map-summary-subagent-tool {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.apg-map-summary-subagent-title {
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font-mono);
}

.apg-map-summary-subagent-tool {
  color: var(--sn-sys-on-surface-dim);
  font-family: var(--sn-font-mono);
  font-size: 10px;
}

.apg-map-summary-hints {
  display: grid;
  gap: 4px;
}

.apg-map-summary-hint {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
  overflow: hidden;
  padding: 4px 6px;
  border: 1px solid var(--sn-border);
  border-radius: 4px;
  background: var(--sn-sys-surface-raised);
  color: var(--sn-sys-on-surface-dim);
}

.apg-map-summary-hint-title,
.apg-map-summary-hint-prompt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.apg-map-summary-hint-title {
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font-mono);
}

.apg-map-summary-hint-prompt {
  color: var(--sn-sys-on-surface-dim);
}

.apg-stats {
  min-width: 0;
  flex-wrap: wrap;
}

.apg-run {
  flex: 1 0 100%;
}

.apg-run[data-mismatch] {
  color: var(--sn-sys-warning);
}
`;
