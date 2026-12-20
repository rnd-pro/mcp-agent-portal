export default /*css*/ `
:host,
topology-panel {
  display: block;
  height: 100%;

  & .topo-main {
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--sn-sys-surface-panel);
    color: var(--sn-sys-on-surface);
  }

  & .topo-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--sn-space-lg);
  }
}
`;
