export default `
pg-agent-process-graph {
  display: block;
  height: 100%;
  min-height: 0;
}

apg-stat-item,
apg-map-metric,
apg-map-tool-row,
apg-map-subagent,
apg-map-hint,
apg-step-item,
apg-step-event {
  display: block;
}

.apg-stats-list {
  display: contents;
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
  --apg-toolbar-height: calc(2 * var(--sn-step-12) + var(--sn-space-lg));
  --apg-footer-height: calc(var(--sn-step-12) + var(--sn-step-3));
  --apg-marker-size: var(--sn-step-5);
  --apg-track-width: var(--sn-step-1);
  position: absolute;
  display: block;
  z-index: 2;
  inset: var(--steps-top, var(--apg-toolbar-height)) 0 var(--apg-footer-height);
  overflow: auto;
  pointer-events: auto;
  padding: 0 var(--sn-step-7) var(--sn-step-7);
  font: var(--sn-text-md)/1.5 var(--sn-font);
  background: var(--sn-sys-surface);
  overflow-wrap: anywhere;
}
.apg-steps header {
  position: sticky;
  top: 0;
  padding: var(--sn-step-5) 0;
  background: var(--sn-sys-surface);
  font-weight: var(--sn-header-section-title-weight);
  z-index: 1;
}
.apg-steps strong { display: block; color: var(--sn-sys-warning); }
.apg-steps strong[hidden],
.apg-steps small[hidden] { display: none; }
.apg-steps ol {
  margin: var(--sn-space-sm) 0 0 var(--sn-space-sm);
  padding: 0;
  list-style: none;
}
.apg-steps li {
  position: relative;
  padding: 0 0 var(--sn-space-md) calc(var(--apg-marker-size) + var(--sn-space-sm));
  border-left: var(--apg-track-width) solid var(--sn-sys-outline);
  --dot: var(--sn-sys-on-surface-dim);
}
.apg-steps li::before {
  content: '';
  position: absolute;
  left: calc((var(--apg-marker-size) + var(--apg-track-width)) / -2);
  top: calc(var(--apg-marker-size) / 2);
  width: var(--apg-marker-size);
  height: var(--apg-marker-size);
  border-radius: 50%;
  background: var(--dot);
}
.apg-steps li:is([data-status="error"],[data-status="failed"]) { --dot: var(--sn-sys-error); }
.apg-steps li[data-status="completed"] { --dot: var(--sn-sys-success); }
.apg-steps li[data-status="running"] { --dot: var(--sn-sys-accent); }
.apg-steps li:is([data-status="paused"],[data-status="recovery_detected"]) { --dot: var(--sn-sys-warning); }
.apg-steps li[data-status="running"]::before {
  box-shadow: 0 0 0 var(--sn-space-xs) color-mix(in oklab, var(--dot) 25%, transparent);
}
.apg-steps b { margin-left: var(--sn-space-sm); font-size: var(--sn-text-xs); color: var(--dot); }
.apg-steps summary { cursor: pointer; }
.apg-steps summary[data-empty] { list-style: none; }
.apg-steps details > div { padding: var(--sn-step-3); background: var(--sn-sys-surface-raised); }
.apg-steps small {
  display: block;
  color: var(--sn-sys-on-surface-dim);
  font-size: var(--sn-text-xs);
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
  border: 1px solid color-mix(in oklab, var(--sn-sys-error) 56%, var(--sn-border));
  border-radius: 4px;
  background: color-mix(in oklab, var(--sn-sys-error) 12%, var(--sn-sys-surface-panel));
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

.apg-map-summary-list[hidden],
.apg-map-summary-subagents[hidden],
.apg-map-summary-hints[hidden] {
  display: none;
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
