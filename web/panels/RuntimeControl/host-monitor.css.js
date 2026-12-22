export default /*css*/ `
rc-host-trends,
rc-process-tree {
  display: block;
}

.rtc-trends {
  --sn-chart-height: 132px;
  --sn-chart-padding: var(--sn-step-2);
  font-size: var(--sn-text-sm);
  margin-block-end: var(--sn-step-4);
  overflow-wrap: anywhere;

  sn-chart { margin-block-start: var(--sn-step-3); }
  sn-chart[hidden] { display: none; }
}

.rtc-processes {
  overflow: auto;
  margin-block-end: var(--sn-step-4);
  max-block-size: 45vh;
  --rtc-name-width: 142px;
  --rtc-status-width: 96px;
  scroll-padding-inline-start: calc(var(--rtc-name-width) + var(--rtc-status-width));
  font-size: var(--sn-text-sm);
}

.rtc-tree {
  display: table;
  width: 100%;
  min-width: 760px;
  table-layout: fixed;
  border-spacing: 0;
  overflow-wrap: anywhere;

  &[hidden] { display: none; }

  .rtc-tree-head { display: table-header-group; }
  .rtc-tree-body { display: contents; }
  rc-process-group { display: table-row-group; }
  .rtc-tree-children { display: contents; }
  .rtc-tree-row,
  rc-process-child { display: table-row; }

  .rtc-tree-th,
  .rtc-tree-cell {
    display: table-cell;
    padding: var(--sn-step-3);
    box-sizing: border-box;
    text-align: start;
    background: var(--sn-sys-surface-panel);
    border-block-end: 1px solid var(--sn-sys-outline-subtle);
  }

  .rtc-tree-th {
    color: var(--sn-sys-on-surface-dim);
    font-weight: var(--sn-card-title-weight);
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
  }

  :is(.rtc-tree-th, .rtc-tree-cell):nth-child(-n + 2) { position: sticky; }
  .rtc-tree-cell:nth-child(-n + 2) { z-index: 1; }
  .rtc-tree-th:nth-child(-n + 2) { z-index: 3; }

  :is(.rtc-tree-th, .rtc-tree-cell):first-child {
    width: var(--rtc-name-width);
    inset-inline-start: 0;
  }

  :is(.rtc-tree-th, .rtc-tree-cell):nth-child(2) {
    width: var(--rtc-status-width);
    inset-inline-start: var(--rtc-name-width);
    border-inline-end: 1px solid var(--sn-sys-outline-subtle);
  }

  summary { cursor: pointer; }
  a { color: var(--sn-sys-accent); }
  rc-process-group:not(:has(details[open])) rc-process-child { display: none; }
  rc-process-child .rtc-tree-cell:first-child { padding-inline-start: var(--sn-step-8); }
}
`;
