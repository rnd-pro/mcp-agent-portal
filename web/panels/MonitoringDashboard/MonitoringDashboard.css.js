export default /*css*/ `
pg-monitoring-dashboard,
pg-monitor-widget {
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  min-width: 0;
  min-height: 0;
  color: var(--sn-sys-on-surface);
}

pg-monitoring-dashboard {
  .md-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: var(--sn-header-pane-gap);
    padding: var(--sn-space-sm) var(--sn-space-md);
    border-bottom: 1px solid var(--sn-sys-outline);
    background: var(--sn-header-pane-bg);
  }
  .md-toolbar sn-checkbox {
    margin-inline-start: auto;
    align-self: center;
  }
  .md-scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
    scrollbar-gutter: stable;
  }
  .md-scroll > panel-layout {
    height: 100%;
    min-height: calc(var(--md-rows, 3) * 16rem);
  }
  /* The widget supplies its own linked header. Leave Layout's split handles enabled. */
  .md-scroll > panel-layout layout-node > .panel-view:has(> .panel-content > pg-monitor-widget) > .panel-header {
    display: none;
  }
}

pg-monitor-widget {
  background: var(--sn-sys-surface-panel);
  font-size: var(--sn-text-sm);
  .md-details {
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: inherit;
    font-weight: var(--sn-header-section-title-weight);
    text-decoration: none;
    padding: var(--sn-step-3) var(--sn-step-5);
    border-bottom: 1px solid var(--sn-sys-outline-subtle);
  }
  .md-details:hover { color: var(--sn-sys-accent); }
  .md-details span:last-child { font-size: var(--sn-text-lg); }
  .md-message:not(:empty) {
    padding: var(--sn-step-3) var(--sn-step-5);
    color: var(--sn-sys-on-surface-dim);
    overflow-wrap: anywhere;
  }
  .md-message[data-issue] { color: var(--sn-sys-warning); }
  .md-content {
    min-height: 0;
    flex: 1;
    overflow: auto;
    margin: 0;
  }
  .md-content.rtc-trends { padding-inline: var(--sn-step-4); }
  .md-content > details {
    summary { cursor: pointer; }
    summary, > div { padding: var(--sn-step-3) var(--sn-step-5); }
    > div { color: var(--sn-sys-on-surface-dim); }
  }
  .md-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sn-step-4);
    padding: var(--sn-step-3) var(--sn-step-5);
    border-bottom: 1px solid var(--sn-sys-outline-subtle);
    overflow-wrap: anywhere;
  }
  .md-row a { color: var(--sn-sys-accent); }
  .md-row span:last-child {
    color: var(--sn-sys-on-surface-dim);
    text-align: end;
    font-variant-numeric: tabular-nums;
  }
}
`;
