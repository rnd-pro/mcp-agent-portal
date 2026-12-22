export default /*css*/ `
pg-observe-panel {
  display: block;

  .md-observe {
    padding: var(--sn-step-4) var(--sn-step-5);
    background: var(--sn-sys-surface-panel);
    border-bottom: 1px solid var(--sn-sys-outline);
    color: var(--sn-sys-on-surface);
    overflow-wrap: anywhere;

    [hidden] { display: none !important; }
    > summary { cursor: pointer; font-weight: var(--sn-header-section-title-weight); }
    p { margin-block: var(--sn-step-3); }
    fieldset {
      min-width: 0;
      margin-block: var(--sn-step-3);
      border: 1px solid var(--sn-sys-outline-subtle);
      border-radius: var(--sn-step-2);
    }
    label { display: inline-flex; align-items: center; gap: var(--sn-step-2); margin: var(--sn-step-2); }
    select, input[type='number'] {
      font: inherit;
      color: var(--sn-sys-on-surface);
      background: var(--sn-sys-surface);
      border: 1px solid var(--sn-sys-outline);
      border-radius: var(--sn-step-2);
      padding: var(--sn-step-2) var(--sn-step-3);
    }
    input[type='number'] { width: 6rem; }
    .observe-actions { display: flex; flex-wrap: wrap; gap: var(--sn-step-2); }
    [data-status] { color: var(--sn-sys-on-surface-dim); font-variant-numeric: tabular-nums; }
    [data-error] { color: var(--sn-sys-warning); }
    article {
      padding: var(--sn-step-3);
      border-bottom: 1px solid var(--sn-sys-outline-subtle);
    }
    table { border-collapse: collapse; max-width: 100%; }
    th, td {
      padding: var(--sn-step-2);
      text-align: start;
      border-bottom: 1px solid var(--sn-sys-outline-subtle);
    }
    h3, h4 { margin-block: var(--sn-step-3); }
  }
}
`;
