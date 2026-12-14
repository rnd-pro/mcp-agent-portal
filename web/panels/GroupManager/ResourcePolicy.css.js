export default `
pg-resource-policy {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;

  &[hidden] {
    display: none;
  }

  /* A strip of labelled form fields, not a titled header: it keeps its own block size and takes the pane look. */
  .rp-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--sn-header-pane-gap);
    padding: var(--sn-space-sm) var(--sn-space-md);
    border-bottom: 1px solid var(--sn-sys-outline);
    background: var(--sn-header-pane-bg);
  }

  .rp-status {
    margin-left: auto;
    align-self: center;
    font-size: var(--sn-text-sm);
    color: var(--sn-sys-on-surface-dim);

    &[data-status="error"] {
      color: var(--sn-sys-danger);
    }

    &[data-status="success"] {
      color: var(--sn-sys-success);
    }
  }

  > sn-async-state {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }

  .rp-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: var(--sn-space-md);
    padding: var(--sn-space-md);
  }

  .rp-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    align-items: end;
    gap: var(--sn-space-sm);
    margin-bottom: var(--sn-space-sm);
  }

  .rp-choices {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-space-md);
    margin-bottom: var(--sn-space-sm);
    font-size: var(--sn-text-sm);

    .rp-providers {
      margin-bottom: 0;
    }
  }

  .rp-choices-label {
    min-width: 120px;
    color: var(--sn-sys-on-surface-dim);
  }

  .rp-providers {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sn-space-md);
    margin-bottom: var(--sn-space-sm);
  }

  .rp-check {
    display: flex;
    align-items: center;
    gap: var(--sn-space-xs);
    font-size: var(--sn-text-sm);
  }

  /* Compact preview tables, also in the capability and host profile editors nested in this one. */
  sn-data-table {
    --sn-data-table-header-white-space: normal;
    --sn-data-table-cell-padding: var(--sn-step-2) var(--sn-step-4);
    --sn-data-table-cell-size: var(--sn-text-sm);
    --sn-data-table-header-size: var(--sn-text-xs);
  }

  .rp-note {
    margin-top: var(--sn-space-sm);
    font-size: var(--sn-text-sm);
    color: var(--sn-sys-on-surface-dim);
  }

  .rp-head,
  pg-policy-row,
  pg-policy-models {
    display: grid;
    align-items: center;
    gap: var(--sn-space-xs);
  }

  .rp-stage-head,
  .rp-role-head,
  .rp-rows pg-policy-row {
    grid-template-columns: 120px 1.2fr 1.6fr 1fr 90px 90px;
  }

  .rp-model-head,
  pg-policy-models {
    grid-template-columns: 120px minmax(0, 1fr);
  }

  .rp-head {
    padding-bottom: var(--sn-space-xs);
    color: var(--sn-header-section-title-color);
    font-size: var(--sn-header-section-title-size);
    font-weight: var(--sn-header-section-title-weight);
    text-transform: var(--sn-header-section-title-transform);
  }

  .rp-rows {
    display: flex;
    flex-direction: column;
    gap: var(--sn-space-xs);
  }

  .pr-label {
    font-family: var(--sn-font-mono);
    font-size: var(--sn-text-sm);
  }

  .pr-models {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
    gap: var(--sn-space-xs);
  }

  pg-policy-row,
  pg-policy-models {
    select,
    input[type="text"],
    input[type="number"] {
      width: 100%;
      min-width: 0;
      background: var(--sn-sys-surface-panel);
      color: var(--sn-sys-on-surface);
      border: 1px solid var(--sn-sys-outline);
      border-radius: var(--sn-radius-md);
      font: inherit;
      font-size: var(--sn-text-sm);
      padding: var(--sn-step-2) var(--sn-step-3);
    }
  }

  [hidden] {
    display: none;
  }
}
`;
