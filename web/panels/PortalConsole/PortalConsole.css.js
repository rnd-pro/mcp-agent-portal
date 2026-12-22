export default `
portal-console-panel {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  block-size: 100%;
  min-block-size: 0;
  background: var(--sn-sys-surface-panel);
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font-mono);
  font-size: var(--sn-text-sm);

  .pc-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-3);
    padding: var(--sn-step-3) var(--sn-step-4);
    border-block-end: 1px solid var(--sn-sys-outline);
    background: var(--sn-sys-surface-raised);

    select,
    input {
      font: inherit;
      color: inherit;
      background: var(--sn-sys-surface-panel);
      border: 1px solid var(--sn-sys-outline);
      border-radius: var(--sn-radius-sm);
      padding: var(--sn-step-1) var(--sn-step-3);
    }

    input {
      flex: 1;
      min-inline-size: 0;
    }
  }

  .pc-issues {
    margin-inline-start: auto;
    color: var(--sn-sys-success);

    &[data-state="issues"] {
      color: var(--sn-sys-danger);
    }
  }

  .pc-count,
  .pc-time,
  .pc-row[data-level="debug"] {
    color: var(--sn-sys-on-surface-dim);
  }

  .pc-rows {
    min-block-size: 0;
    overflow: auto;
    padding: var(--sn-step-2) var(--sn-step-4) var(--sn-step-6);
  }

  pg-console-row {
    display: block;
  }

  .pc-row {
    white-space: pre-wrap;
    overflow-wrap: anywhere;

    &[data-level="warn"] {
      color: var(--sn-sys-warning);
    }

    &[data-level="error"] {
      color: var(--sn-sys-danger);
    }
  }

  .pc-source {
    color: var(--sn-sys-accent);
  }
}
`;
