export default `
:host,
pg-tool-explorer {
  display: block;
  height: 100%;

  sn-list-detail-shell {
    height: 100%;
    --sn-list-detail-main-padding: 0;
  }
}

.te-detail {
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  min-height: 0;
}

.te-tools-grid {
  overflow-y: auto;
  padding: var(--sn-space-lg);
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: var(--sn-space-lg);
  align-content: start;
}
`;
