export default `
pg-peer-review {
  display: block;
  height: 100%;

  sn-list-detail-shell {
    height: 100%;
    --sn-list-detail-sidebar-width: minmax(320px, 42%);
  }

  & .pr-card-full {
    height: 100%;
    display: flex;
    flex-direction: column;
    margin-bottom: 0;
  }

  & .pr-input-stack {
    display: grid;
    gap: var(--sn-step-6);
  }

  & .pr-feedback-body {
    flex: 1;
    background: var(--sn-sys-surface-raised);
    padding: var(--sn-space-lg);
    border-radius: var(--sn-radius-md);
    font-size: var(--sn-text-lg);
    line-height: 1.6;
    border: 1px solid var(--sn-sys-outline);
    white-space: pre-wrap;
    overflow-y: auto;
  }

  & .pr-verdict-row {
    margin-bottom: var(--sn-space-lg);
  }

  & .pr-verdict-badge {
    --sn-badge-font-size: var(--sn-text-lg);
    --sn-badge-padding: var(--sn-step-2) var(--sn-step-6);
  }

  & .pr-result-preview {
    background: transparent;
    border: none;
    padding: 0;
  }

  & .pr-result-text {
    margin: 0;
    white-space: pre-wrap;
    font-size: var(--sn-text-md);
    line-height: 1.6;
  }

  & .pr-spin {
    animation: spin 2s linear infinite;
  }
}
`;
