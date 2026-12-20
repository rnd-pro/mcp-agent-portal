export default /*css*/ `
:host,
pg-live-orchestration {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--sn-sys-surface);

  graph-explorer-shell {
    flex: 1;
    min-height: 0;

    .live-toolbar {
      flex-wrap: nowrap;
      justify-content: flex-start;
      align-items: center;
      overflow-x: auto;
      scrollbar-width: thin;

      > * {
        flex-shrink: 0;
      }
    }

    .graph-explorer-btn[aria-pressed="true"] {
      color: var(--sn-sys-accent);
      border-color: var(--sn-sys-accent);
    }
  }

  select {
    min-width: 0;
    max-width: 16ch;
    min-height: var(--sn-button-min-height);
    padding: var(--sn-field-control-padding);
    border: var(--sn-field-control-border-width) solid var(--sn-field-control-border);
    border-radius: var(--sn-field-control-radius);
    background: var(--sn-field-control-bg);
    color: var(--sn-field-control-color);
    font: inherit;
    font-size: var(--sn-field-control-font-size);
    text-overflow: ellipsis;
  }

  .live-inspector {
    flex: none;
    max-height: 38%;
    overflow: auto;
    padding: var(--sn-layout-menu-action-padding);
    border-top: 1px solid var(--sn-sys-outline);
    font-size: var(--sn-text-sm);
    overflow-wrap: anywhere;

    [role="status"] {
      color: var(--sn-sys-warning);
    }
  }

  .live-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sn-button-gap);

    select {
      max-width: min(100%, 36ch);
    }
  }

  .live-details {
    margin-top: var(--sn-card-footer-gap);
    color: var(--sn-sys-on-surface-dim);
  }

  .live-diagnostics {
    margin-top: var(--sn-card-footer-gap);
    white-space: pre-wrap;
  }
}
`;
