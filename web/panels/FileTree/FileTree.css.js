export default `
:host,
pg-file-tree {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;

  sn-async-state {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
  }

  sn-tree-panel {
    --sn-tree-gap: 4px;
    --sn-tree-indent: 16px;
    --sn-tree-panel-row-min-height: 22px;
    --sn-tree-row-padding-block: 2px;
    --sn-tree-panel-label-weight: 500;
    --sn-tree-badge-radius: 8px;
    --sn-tree-badge-size: 10px;
    flex: 1 1 auto;
    min-height: 0;
  }
}
`;
