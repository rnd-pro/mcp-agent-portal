export default `
  pg-ctx-panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow-y: auto;
    font-size: 12px;
    padding: 0;
    font-family: var(--sn-font);
  }
  pg-ctx-outline-item,
  pg-ctx-line {
    display: block;
  }
  .pg-ctx-outline { padding: 0; }
  .pg-ctx-body { padding: 8px; }
  .pg-outline-section[hidden],
  .pg-ctx-lines[hidden],
  .pg-ctx-raw[hidden],
  .pg-ctx-sig[hidden],
  .pg-ctx-test[hidden],
  .pg-ctx-desc[hidden] {
    display: none;
  }
  pg-ctx-panel sn-empty-state {
    padding: var(--sn-space-6);
    font-style: italic;
  }
  .pg-outline-section {
    border-bottom: 1px solid var(--sn-sys-outline);
    padding: 8px;
  }
  .pg-outline-section > sn-section-header {
    padding: var(--sn-space-1) var(--sn-space-1) var(--sn-space-2);
  }
  .pg-outline-item {
    --sn-icon-font: 'Material Symbols Outlined';
    --sn-list-item-padding: 4px 8px;
    --sn-list-item-radius: 4px;
    --sn-list-item-label-font: var(--sn-font-mono);
    --sn-list-item-label-size: 11px;
    --sn-list-item-label-color: var(--sn-cat-server);
    --sn-list-item-description-display: none;
    --sn-list-item-icon-size: 13px;
    --sn-list-item-icon-color: var(--sn-cat-server);
  }
  .pg-ctx-sig {
    font-family: var(--sn-font-mono);
    font-size: 11px;
    padding: 6px 8px;
    margin: 4px 0;
    background: var(--sn-sys-surface);
    border-radius: 4px;
    border-left: 3px solid var(--sn-cat-server);
    color: var(--sn-sys-on-surface-dim);
  }
  .pg-ctx-desc { padding: 4px 0; color: var(--sn-sys-on-surface); }
  .pg-ctx-test {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 3px 0;
    font-size: 12px;
  }
  .pg-ctx-test-icon {
    font-size: 12px;
  }
  .pg-ctx-raw {
    font-size: 11px;
    color: var(--sn-sys-on-surface-dim);
  }
`;
