export default `
pg-marketplace {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--sn-sys-surface-panel);
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font);
  font-size: var(--sn-text-md);

  .mp-mode-toggle,
  .mp-tabs {
    display: flex;
    gap: var(--sn-step-1);
  }

  .mp-mode-section {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;

    &[hidden] {
      display: none;
    }
  }

  .mp-toolbar {
    display: flex;
    flex-shrink: 0;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-4);
    padding: var(--sn-step-4) var(--sn-step-8);
    border-bottom: 1px solid var(--sn-sys-outline);
    background: var(--sn-sys-surface);
  }

  /* Compact control without form spacing, so the search field matches the tab row. */
  .mp-search-field {
    flex: 1 1 200px;
    min-width: 0;
    --sn-field-compact-margin-block-end: 0;
  }

  .mp-search-input {
    width: 100%;
  }

  .mp-scrollable {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
  }

  .mp-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    align-content: start;
    gap: var(--sn-step-6);
    padding: var(--sn-step-8);

    &[hidden] {
      display: none;
    }
  }

  sn-empty-state[hidden],
  .material-symbols-outlined[hidden] {
    display: none;
  }

  .mp-custom-form {
    max-width: 480px;
    padding: var(--sn-step-8);
  }

  .mp-form-desc {
    margin: var(--sn-step-2) 0 var(--sn-step-8);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-sm);
    line-height: 1.5;
  }

  .mp-required {
    color: var(--sn-sys-danger);
  }

  .mp-hint {
    color: var(--sn-sys-on-surface-dim);
    font-weight: normal;
  }

  .mp-form-status {
    min-height: 18px;
    margin-top: var(--sn-step-5);
    font-size: var(--sn-text-sm);

    &.success {
      color: var(--sn-sys-success);
    }

    &.error {
      color: var(--sn-sys-danger);
    }

    &.warning {
      padding: var(--sn-step-5) var(--sn-step-8);
      color: var(--sn-sys-warning);
    }
  }

  .mp-context-intro {
    flex-shrink: 0;
    margin: 0;
    padding: var(--sn-step-6) var(--sn-step-8);
    border-bottom: 1px solid var(--sn-sys-outline);
    background: var(--sn-sys-surface-raised);
    color: var(--sn-sys-on-surface-dim);
    line-height: 1.5;
  }

  .mp-card-installed {
    opacity: 0.5;
  }

  .mp-card-removing {
    opacity: 0;
    transform: scale(0.95);
    transition: opacity 0.3s, transform 0.3s;
  }
}
`;
