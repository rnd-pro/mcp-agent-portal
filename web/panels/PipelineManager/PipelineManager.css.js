export default `
:host,
pg-pipeline-mgr {
  display: block;
  height: 100%;

  sn-list-detail-shell {
    height: 100%;
  }
}

.pm-detail {
  min-width: 0;
}

.pm-detail-section {
  max-width: 800px;
  width: 100%;
  margin: 0 auto;
}

.pm-detail-heading {
  margin-block-end: 24px;
}

.pm-detail-title {
  margin: 0 0 8px;
  color: var(--sn-sys-on-surface);
  font-size: 16px;
  font-weight: 600;
}

.pm-detail-desc {
  color: var(--sn-sys-on-surface-dim);
  font-size: 12px;
  line-height: 1.5;
}

.pm-steps {
  display: grid;
  gap: 12px;
}
`;
