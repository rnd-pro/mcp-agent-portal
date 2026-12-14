export default `
pg-code-nav-list {
  display: flex;
  flex-direction: column;
  min-block-size: 0;
  max-block-size: 40%;
  border-top: 1px solid var(--sn-sys-outline-subtle);
  background: var(--sn-sys-surface-panel);
  font-size: var(--sn-text-sm);

  &[hidden] {
    display: none;
  }

  header {
    display: flex;
    align-items: center;
    gap: var(--sn-step-3);
    padding: var(--sn-step-2) var(--sn-step-4);
  }

  .nav-heading {
    flex: 1;
    min-inline-size: 0;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .nav-close {
    display: inline-flex;
    border: 0;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }

  .nav-note {
    margin: 0;
    padding: 0 var(--sn-step-4) var(--sn-step-2);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
  }

  .nav-items {
    overflow: auto;
    padding: 0 var(--sn-step-2) var(--sn-step-2);
  }

  .nav-group {
    margin: var(--sn-step-2) var(--sn-step-2) 0;
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
    font-weight: 600;
  }

  .nav-item {
    display: flex;
    gap: var(--sn-step-4);
    inline-size: 100%;
    padding: var(--sn-step-1) var(--sn-step-2);
    border: 0;
    border-radius: var(--sn-radius-sm);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;

    &[hidden] {
      display: none;
    }

    &:hover,
    &:focus-visible {
      background: color-mix(in oklch, var(--sn-sys-accent) var(--sn-sys-state-hover-mix), transparent);
    }
  }

  .nav-label {
    font-family: var(--sn-font-mono);
    white-space: nowrap;
  }

  .nav-detail {
    min-inline-size: 0;
    overflow: hidden;
    color: var(--sn-sys-on-surface-dim);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
`;
