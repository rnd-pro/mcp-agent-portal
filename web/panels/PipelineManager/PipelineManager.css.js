export default `
:host,
pg-pipeline-mgr {
  display: block;
  height: 100%;

  sn-list-detail-shell {
    height: 100%;
  }

  /* The header height is fixed, so the run label stays on one line and the selected name truncates instead. */
  & sn-button[slot='detail-actions'] {
    flex-shrink: 0;
    white-space: nowrap;
  }

  & .pm-detail {
    min-width: 0;
  }

  & .pm-detail-section {
    max-width: 800px;
    width: 100%;
    margin: 0 auto;
  }

  & .pm-detail-desc {
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-sm);
    line-height: 1.5;
  }

  & .pm-steps {
    display: grid;
    gap: var(--sn-step-6);
  }
}
`;
