export default `
  pg-health-panel { display:block; height:100%; overflow-y:auto; padding:16px; font-family:var(--sn-font); }
  .pg-health-content { min-height: 100%; }
  .pg-health-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(200px,1fr)); gap:12px; align-content:start; }
  .pg-health-grid[hidden] { display: none; }
  .pg-health-cards { display: contents; }
  pg-health-metric-card,
  pg-health-metric-item { display: block; }
  pg-health-panel sn-card { --sn-card-margin-block-end: 0; }
  .pg-health-score-card { text-align:center; grid-column:1/-1; padding:20px; }
  .pg-health-score { font-size:56px; font-weight:800; font-family:var(--sn-font-mono); }
  .pg-health-score.good { color: var(--sn-sys-success); }
  .pg-health-score.warning { color: var(--sn-sys-warning); }
  .pg-health-score.critical { color: var(--sn-sys-danger); }
  .pg-health-score-label { font-size:11px; text-transform:uppercase; letter-spacing:1px; color:var(--sn-sys-on-surface-dim); margin-top:4px; }
  pg-health-panel sn-card > sn-section-header {
    margin-block-end: var(--sn-space-2);
  }
  pg-health-panel sn-banner {
    display: flex; align-items: center; gap: 6px;
    margin-top: 12px;
  }
  pg-health-panel sn-banner[hidden] { display: none; }
  pg-health-panel sn-banner .material-symbols-outlined { font-size: var(--sn-badge-font-size); }
  pg-health-panel sn-empty-state { padding:40px; font-style:italic; font-size:13px; }
  .pg-health-error { color:var(--sn-sys-danger); }
  .pg-pulse { animation:pulse 1.5s ease infinite; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} }
`;
