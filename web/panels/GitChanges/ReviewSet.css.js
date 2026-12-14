export default `
pg-review-set {
  display: block;
  height: 100%;

  &[hidden] {
    display: none;
  }

  [hidden] {
    display: none;
  }

  .review-list {
    display: grid;
    gap: var(--sn-step-4);

    .entries {
      display: grid;
      gap: var(--sn-step-6);
    }
  }

  .summary p:not([hidden]) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-3);
    margin: 0;
    padding: var(--sn-step-2) var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
  }

  .summary {
    display: grid;
    gap: var(--sn-step-2);

    .line strong {
      color: var(--sn-sys-on-surface);
    }

    .publication[data-state="not_published"],
    .head-update {
      color: var(--sn-sys-warning);
    }

    .head label {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--sn-step-2);
    }

    .head input {
      inline-size: 10ch;
      padding: var(--sn-step-2) var(--sn-step-3);
      border: 1px solid var(--sn-sys-outline);
      border-radius: var(--sn-radius-sm);
      background: var(--sn-sys-surface);
      color: var(--sn-sys-on-surface);
      font-family: var(--sn-code-font-family, monospace);
      font-size: var(--sn-text-xs);
    }

    .actions {
      justify-content: space-between;
    }
  }

  .review-detail {
    display: grid;
    gap: var(--sn-step-4);
  }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-2);

    .views {
      display: inline-flex;
      flex-wrap: wrap;
      gap: var(--sn-step-2);

      sn-button[aria-pressed="true"] {
        outline: 1px solid var(--sn-sys-outline-focus);
      }
    }
  }

  .commit-note {
    margin: 0;
    color: var(--sn-sys-warning);
    font-size: var(--sn-text-xs);
  }
}
`;
