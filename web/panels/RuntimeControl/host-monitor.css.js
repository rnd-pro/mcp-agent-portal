export default /*css*/ `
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
  width: 100%;
  min-width: 760px;
  table-layout: fixed;
  border-spacing: 0;
  overflow-wrap: anywhere;

  th, td {
    padding: var(--sn-step-3);
    box-sizing: border-box;
    text-align: start;
    background: var(--sn-sys-surface-panel);
    border-block-end: 1px solid var(--sn-sys-outline-subtle);
  }

  th {
    color: var(--sn-sys-on-surface-dim);
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
  }

  :is(th, td):nth-child(-n + 2) { position: sticky; }
  td:nth-child(-n + 2) { z-index: 1; }
  th:nth-child(-n + 2) { z-index: 3; }

  :is(th, td):first-child {
    width: var(--rtc-name-width);
    inset-inline-start: 0;
  }

  :is(th, td):nth-child(2) {
    width: var(--rtc-status-width);
    inset-inline-start: var(--rtc-name-width);
    border-inline-end: 1px solid var(--sn-sys-outline-subtle);
  }

  summary { cursor: pointer; }
  a { color: var(--sn-sys-accent); }
  tbody:not(:has(details[open])) tr + tr { display: none; }
  tr + tr td:first-child { padding-inline-start: var(--sn-step-8); }
}
`;
