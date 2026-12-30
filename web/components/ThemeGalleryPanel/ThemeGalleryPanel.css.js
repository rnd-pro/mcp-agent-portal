export default `
pg-theme-gallery-panel {
  container-type: inline-size;
  --tg-dim: color-mix(in oklab, var(--sn-sys-on-surface) 74%, var(--sn-sys-surface-panel));
  --tg-line: color-mix(in oklab, var(--sn-sys-on-surface) 17%, var(--sn-sys-surface-panel));
  --tg-weight-regular: 400;
  --tg-weight-semibold: 600;
  --tg-weight-display: 650;
  --tg-weight-bold: 700;
  --tg-size-title: var(--sn-text-2xl);
  display: flex;
  flex-direction: column;
  gap: var(--sn-space-md);
  height: 100%;
  min-width: 0;
  padding: 0;
  box-sizing: border-box;
  background: var(--sn-sys-surface-panel);
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font);
  font-size: var(--sn-font-size);

  & .tg-side, & .tg-main { display: flex; flex-direction: column; gap: var(--sn-space-sm); min-width: 0; min-height: 0; }
  & .tg-side { align-items: stretch; gap: 16px; }
  & .tg-search { position: relative; }
  & .tg-search::before, & .tg-search::after { content: ""; position: absolute; pointer-events: none; }
  & .tg-search::before { inset-inline-start: 11px; top: 10px; inline-size: 9px; block-size: 9px; border: 1.5px solid var(--tg-dim); border-radius: 50%; }
  & .tg-search::after { inset-inline-start: 19px; top: 20px; inline-size: 5px; border-block-start: 1.5px solid var(--tg-dim); transform: rotate(45deg); transform-origin: 0 0; }
  & .tg-search input { min-block-size: 34px; inline-size: 100%; box-sizing: border-box; padding: 0 10px 0 34px; color: inherit; font: inherit; font-size: var(--sn-text-sm); background: var(--sn-sys-surface-raised); border: 1px solid var(--tg-line); border-radius: 0; }
  & .tg-search input::placeholder { color: var(--tg-dim); opacity: 1; }
  & .tg-body { display: flex; flex-direction: column; gap: var(--sn-space-md); min-height: 0; flex: 1; overflow: auto; padding: var(--sn-step-6) var(--sn-step-9); box-sizing: border-box; }
  & .tg-families, & .tg-filter-group { display: flex; flex-direction: column; gap: 2px; }
  & .tg-filters { display: flex; flex-direction: column; gap: 16px; }
  & .tg-group-head { margin: 0; font-size: 12px; color: var(--tg-dim); }
  & .tg-row { display: flex; align-items: center; justify-content: space-between; gap: var(--sn-space-sm); min-height: 26px; padding: 0 8px; margin-inline: -8px; color: inherit; font: inherit; font-size: 13px; text-align: start; background: transparent; border: 0; border-radius: 0; cursor: pointer; }
  & .tg-row:hover { background: color-mix(in oklab, var(--sn-sys-on-surface) 7%, var(--sn-sys-surface-panel)); }
  & .tg-row[aria-pressed="true"] { background: var(--sn-sys-on-surface); color: var(--sn-sys-surface-panel); }
  & .tg-row[aria-pressed="true"] .tg-count { color: var(--sn-sys-surface-panel); }
  & .tg-row-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  & .tg-row-task { font-weight: var(--tg-weight-bold); font-variant-numeric: tabular-nums; }
  & .tg-count { margin: 0; font-size: var(--sn-text-sm); color: var(--tg-dim); font-variant-numeric: tabular-nums; }
  & .tg-bar-host { display: flex; flex-direction: column; gap: var(--sn-space-sm); }
  & .tg-bar-host[hidden] { display: none; }
  & .tg-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 10px 14px; box-sizing: border-box; font-size: var(--sn-text-sm); }
  & .tg-bar-text { margin: 0; }
  & .tg-bar-actions { display: flex; flex-wrap: wrap; gap: var(--sn-space-sm); }
  & .tg-bar-applied { background: var(--sn-sys-on-surface); color: var(--sn-sys-surface-panel); }
  & .tg-bar-applied .tg-button, & .tg-bar-applied .tg-button:hover { background: var(--sn-sys-surface-panel); color: var(--sn-sys-on-surface); border-color: var(--sn-sys-surface-panel); }
  & .tg-bar-fault { background: var(--sn-sys-surface-raised); color: var(--sn-sys-on-surface); border: 2px solid var(--sn-sys-danger); }
  & .tg-status { margin: 0; font-size: var(--sn-text-sm); }
  & .tg-status:not(:empty) { padding: var(--sn-space-xs) var(--sn-space-sm); }
  & .tg-status[data-tone="error"] { border: 2px solid var(--sn-sys-danger); }
  & .tg-status[data-tone="success"] { border: 2px solid var(--sn-sys-success); }
  & .tg-notice { margin: 0; padding: var(--sn-space-xs) var(--sn-space-sm); border: 2px solid var(--sn-sys-warning); font-size: var(--sn-text-sm); }
  & .tg-loading, & .tg-empty { margin: 0; color: var(--tg-dim); }
  & .tg-grid { min-width: 0; display: flex; flex-direction: column; gap: var(--sn-space-lg); }
  & .tg-results { display: flex; flex-direction: column; gap: var(--sn-space-lg); }
  & .tg-results-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--sn-space-sm); }
  & .tg-results-head .tg-gallery-title { font-size: var(--tg-size-title); }
  & .tg-result-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 13px 14px; }
  & .tg-overview, & .tg-family-view, & .tg-compare-view { display: flex; flex-direction: column; gap: var(--sn-space-lg); }
  & .tg-gallery-title { margin: 0; font-size: 24px; line-height: 1.1; font-weight: var(--tg-weight-display); letter-spacing: -0.025em; }
  & .tg-section-head { display: flex; gap: var(--sn-space-sm); align-items: baseline; margin: 0; font-size: var(--sn-text-md); }
  & .tg-ready { display: grid; grid-template-columns: minmax(0, 264px) repeat(3, minmax(0, 196px)); justify-content: start; gap: 18px; align-items: start; padding-block-end: 8px; border-block-end: 1px solid var(--tg-line); }
  & .tg-ready[data-more] { grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); }
  & .tg-ready[data-more] .tg-ready-head { grid-column: 1 / -1; }
  & .tg-ready-head, & .tg-board-head { display: flex; flex-direction: column; gap: var(--sn-space-xs); }
  & .tg-board-head { flex-direction: row; flex-wrap: wrap; align-items: baseline; gap: var(--sn-space-md); }
  & .tg-sheets { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px 30px; }
  & .tg-sheet { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  & .tg-sheet-head { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
  & .tg-sheet-head .tg-section-head { min-width: 0; font-size: 15px; font-weight: var(--tg-weight-semibold); overflow-wrap: anywhere; }
  & .tg-sheet-head .tg-button { margin-inline-start: auto; border: 0; white-space: nowrap; }
  & .tg-sheet-task { font-size: var(--tg-size-title); font-weight: var(--tg-weight-bold); font-variant-numeric: tabular-nums; }
  & .tg-sheet-task:empty { display: none; }
  & .tg-sheet-note { font-size: var(--sn-text-sm); color: var(--tg-dim); }
  & .tg-sheet-text { margin: 0; font-size: var(--sn-text-sm); color: var(--tg-dim); }
  & .tg-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: var(--sn-space-sm); }
  & .tg-sheet .tg-cards { gap: var(--sn-step-3) var(--sn-step-6); }
  & .tg-sheet .tg-picture { aspect-ratio: 16 / 9; }
  & .tg-sheet .tg-cards[data-pair] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  & .tg-family-view .tg-cards { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px 18px; }
  & .tg-family-head { display: flex; align-items: flex-end; gap: 18px; min-width: 0; }
  & .tg-family-head > .tg-sheet-task { font-size: calc(var(--sn-text-2xl) * 3.5); line-height: 0.86; letter-spacing: -0.055em; }
  & .tg-family-title { display: flex; flex-direction: column; gap: var(--sn-space-xs); min-width: 0; flex: 1; }
  & .tg-family-name { margin: 0; font-size: 24px; line-height: 1.1; font-weight: var(--tg-weight-display); letter-spacing: -0.025em; }
  & .tg-family-head .tg-button { margin-inline-start: auto; }
  & .tg-card { display: flex; flex-direction: column; gap: var(--sn-space-xs); min-width: 0; padding: 0; font: inherit; font-size: 12px; text-align: start; color: inherit; background: none; border: 0; border-radius: 0; cursor: pointer; }
  & .tg-card[aria-current="true"] .tg-picture { box-shadow: 0 0 0 2px var(--sn-sys-surface-panel), 0 0 0 5px var(--sn-sys-on-surface); }
  & .tg-card[data-in-use="true"] .tg-picture { box-shadow: 0 0 0 2px var(--sn-sys-surface-panel), 0 0 0 5px var(--sn-sys-accent); }
  & .tg-card[data-picked="true"] .tg-picture { background-color: color-mix(in oklab, var(--sn-sys-accent) 45%, transparent); box-shadow: 0 0 0 3px var(--sn-sys-accent); }
  & :is(.tg-card, .tg-button, .tg-row, .tg-segment-button, .tg-search input):focus-visible { outline: 3px solid var(--sn-sys-on-surface); outline-offset: 4px; }
  & :is(.tg-bar, .tg-tray) :is(.tg-button, .tg-segment-button):focus-visible { outline-color: var(--sn-sys-surface-panel); }
  & .tg-card-name { font-weight: var(--tg-weight-semibold); overflow-wrap: anywhere; }
  & .tg-card-text { color: var(--tg-dim); }
  & .tg-card-meta { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--sn-space-xs); }
  & .tg-card-task { font-weight: var(--tg-weight-bold); font-variant-numeric: tabular-nums; }
  & .tg-state { display: inline-flex; align-items: center; gap: var(--sn-space-xs); font-weight: var(--tg-weight-semibold); color: var(--tg-dim); }
  & .tg-state::before { content: ""; flex: none; inline-size: 9px; block-size: 9px; border-radius: 50%; border: 1px solid currentColor; box-sizing: border-box; }
  & .tg-state[data-state="ready"]::before { background: radial-gradient(circle, currentColor 0 2px, transparent 2.5px); }
  & .tg-state[data-in-use="true"]::before { background: var(--sn-sys-accent); border-color: var(--sn-sys-accent); }
  & .tg-state[data-state="concept"]::before { border: 0; background: linear-gradient(currentColor, currentColor) top left / 4px 1px no-repeat, linear-gradient(currentColor, currentColor) top left / 1px 4px no-repeat, linear-gradient(currentColor, currentColor) bottom right / 4px 1px no-repeat, linear-gradient(currentColor, currentColor) bottom right / 1px 4px no-repeat; }
  & .tg-picture { position: relative; display: flex; align-items: center; justify-content: center; aspect-ratio: 640 / 400; overflow: hidden; border-radius: 0; background: var(--sn-sys-surface-sunken); }
  & .tg-picture img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 0 0; }
  & .tg-picture-pair img + img { clip-path: polygon(62% 0, 100% 0, 100% 100%, 38% 100%); }
  & .tg-picture-usable img { outline: 1px solid var(--tg-line); outline-offset: -1px; }
  & .tg-picture.tg-picture-missing { flex-direction: column; gap: 4px; color: var(--tg-dim); font-size: var(--sn-text-sm); padding: var(--sn-space-sm); text-align: center; background: repeating-linear-gradient(45deg, var(--sn-sys-surface-panel) 0 6px, color-mix(in oklab, var(--sn-sys-on-surface) 7%, var(--sn-sys-surface-panel)) 6px 12px); outline: 1px solid var(--tg-line); outline-offset: -1px; }
  & .tg-picture-concept { background: none; }
  & .tg-picture-concept img { inset: var(--sn-step-3); width: calc(100% - var(--sn-step-7)); height: calc(100% - var(--sn-step-7)); }
  & .tg-picture.tg-picture-concept::before { content: ""; position: absolute; inset: 0; pointer-events: none; --loc-mark: color-mix(in oklab, var(--sn-sys-on-surface) 50%, transparent); background:
    linear-gradient(var(--loc-mark), var(--loc-mark)) left 0 top 0 / 6px 1px no-repeat,
    linear-gradient(var(--loc-mark), var(--loc-mark)) left 0 top 0 / 1px 6px no-repeat,
    linear-gradient(var(--loc-mark), var(--loc-mark)) right 0 top 0 / 6px 1px no-repeat,
    linear-gradient(var(--loc-mark), var(--loc-mark)) right 0 top 0 / 1px 6px no-repeat,
    linear-gradient(var(--loc-mark), var(--loc-mark)) left 0 bottom 0 / 6px 1px no-repeat,
    linear-gradient(var(--loc-mark), var(--loc-mark)) left 0 bottom 0 / 1px 6px no-repeat,
    linear-gradient(var(--loc-mark), var(--loc-mark)) right 0 bottom 0 / 6px 1px no-repeat,
    linear-gradient(var(--loc-mark), var(--loc-mark)) right 0 bottom 0 / 1px 6px no-repeat; }
  & .tg-picture small { font-size: var(--sn-text-xs); }
  & .tg-detail { display: flex; flex-direction: column; gap: 14px; min-width: 0; min-height: 0; overflow: auto; padding: 16px 18px; box-sizing: border-box; }
  & .tg-detail[hidden] { display: none; }
  & .tg-body > * { flex: none; }
  & .tg-detail-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sn-space-sm); }
  & .tg-icon-button { min-inline-size: 32px; justify-content: center; font-size: 18px; line-height: 1; }
  & .tg-detail-title { margin: 0; font-size: 26px; line-height: 1.1; font-weight: var(--tg-weight-display); letter-spacing: -0.025em; }
  & .tg-detail-text { margin: 0; }
  & .tg-mode-row { display: flex; align-items: center; justify-content: space-between; gap: var(--sn-space-sm); }
  & .tg-mode-label { color: var(--tg-dim); }
  & .tg-segment { display: inline-flex; border: 1px solid var(--tg-line); }
  & .tg-segment-button { min-height: 32px; padding: 0 12px; font: inherit; color: inherit; background: var(--sn-sys-surface-raised); border: 0; border-radius: 0; cursor: pointer; }
  & .tg-segment-button[aria-pressed="true"] { background: var(--sn-sys-on-surface); color: var(--sn-sys-surface-panel); }
  & .tg-options { display: grid; gap: 6px; font-size: var(--sn-text-sm); }
  & .tg-option-row { display: flex; justify-content: space-between; gap: var(--sn-space-md); }
  & .tg-option-label { color: var(--tg-dim); }
  & .tg-option-values { text-align: end; }
  & .tg-concept { display: flex; flex-direction: column; gap: 6px; padding: 12px 14px; box-sizing: border-box; border: 1px dashed var(--tg-dim); font-size: var(--sn-text-sm); }
  & .tg-concept strong { font-size: var(--sn-text-md); }
  & .tg-interface-approval { min-inline-size: 0; gap: var(--sn-space-sm); }
  & .tg-interface-approval p { margin: 0; overflow-wrap: anywhere; }
  & .tg-interface-digest { display: block; min-inline-size: 0; overflow-wrap: anywhere; font-size: var(--sn-text-xs); }
  & .tg-interface-actions { min-inline-size: 0; flex-direction: column; align-items: flex-start; }
  & .tg-interface-reason { margin: 0; flex-basis: 100%; overflow-wrap: anywhere; color: var(--sn-sys-danger); font-size: var(--sn-text-sm); }
  & .tg-pending { display: flex; flex-direction: column; gap: var(--sn-space-sm); padding-block-end: 8px; border-block-end: 1px solid var(--tg-line); }
  & .tg-facts { display: grid; gap: var(--sn-space-xs); margin: 0; font-size: var(--sn-text-sm); }
  & .tg-fact { display: grid; grid-template-columns: minmax(96px, auto) 1fr; gap: var(--sn-space-sm); margin: 0; }
  & .tg-fact dt { color: var(--tg-dim); }
  & .tg-fact dd { margin: 0; }
  & .tg-extra-pictures { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: var(--sn-space-sm); }
  & .tg-extra { margin: 0; display: flex; flex-direction: column; gap: var(--sn-space-xs); font-size: var(--sn-text-sm); }
  & .tg-actions { display: flex; flex-wrap: wrap; gap: var(--sn-space-sm); align-items: center; }
  & .tg-button { align-self: flex-start; min-height: 32px; padding: 0 var(--sn-space-md); color: inherit; font: inherit; background: var(--sn-sys-surface-raised); border: 1px solid var(--tg-line); border-radius: var(--sn-radius-sm); cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
  & .tg-button-primary { background: var(--sn-sys-on-surface); color: var(--sn-sys-surface-panel); border-color: var(--sn-sys-on-surface); }
  & .tg-button:disabled { opacity: 0.5; cursor: default; }
  & .tg-tray { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; padding: 10px 14px; box-sizing: border-box; background: var(--sn-sys-on-surface); color: var(--sn-sys-surface-panel); font-size: var(--sn-text-sm); }
  & .tg-tray[hidden] { display: none; }
  & .tg-tray .tg-button { background: var(--sn-sys-surface-panel); color: var(--sn-sys-on-surface); border-color: var(--sn-sys-surface-panel); }
  & .tg-tray-title { font-weight: var(--tg-weight-display); }
  & .tg-tray-picks { display: flex; align-items: center; gap: 8px; }
  & .tg-tray-pick { display: inline-flex; }
  & .tg-tray-pick .tg-picture { inline-size: 64px; }
  & .tg-tray-hint { color: var(--sn-sys-surface-panel); }
  & .tg-compare { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: var(--sn-text-sm); }
  & .tg-compare th, & .tg-compare td { padding: var(--sn-space-sm); text-align: start; vertical-align: top; border-block-end: 1px solid var(--tg-line); }
  & .tg-compare thead th:first-child, & .tg-compare tbody th { inline-size: 150px; font-weight: var(--tg-weight-semibold); color: var(--tg-dim); }
  & .tg-compare thead th { font-weight: var(--tg-weight-regular); color: inherit; }
  & .tg-compare .tg-picture { inline-size: 100%; }
  & .tg-compare-name { display: block; margin-block-start: var(--sn-space-xs); font-size: var(--tg-size-title); font-weight: var(--tg-weight-display); line-height: 1.15; }
  & .tg-compare td { white-space: pre-line; }
  & .tg-compare .tg-actions { flex-direction: column; align-items: flex-start; }
  & .tg-ideas { display: flex; flex-direction: column; gap: 4px; margin-top: auto; padding-block-start: 12px; border-block-start: 1px solid var(--tg-line); }
  & .tg-ideas[hidden] { display: none; }
  & .tg-idea-block { display: flex; flex-direction: column; gap: var(--sn-space-xs); }
  & .tg-idea-head { margin: 0; font-size: 13px; font-weight: var(--tg-weight-semibold); }
  & .tg-empty-result { display: flex; flex-direction: column; gap: var(--sn-space-sm); align-items: flex-start; }
}

@container (min-width: 900px) {
  pg-theme-gallery-panel .tg-body { display: grid; grid-template-columns: 212px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); gap: 0; padding: 0; overflow: hidden; }
  pg-theme-gallery-panel[data-detail] .tg-body { grid-template-columns: 212px minmax(0, 1fr) 470px; }
  pg-theme-gallery-panel .tg-side, pg-theme-gallery-panel .tg-main, pg-theme-gallery-panel .tg-detail { min-height: 0; overflow: auto; }
  pg-theme-gallery-panel .tg-side { padding: var(--sn-step-8) var(--sn-step-7); }
  pg-theme-gallery-panel .tg-main { padding: var(--sn-step-6) var(--sn-step-9); }
  pg-theme-gallery-panel .tg-main, pg-theme-gallery-panel .tg-detail { border-inline-start: 1px solid var(--tg-line); }
  pg-theme-gallery-panel .tg-sheets { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  pg-theme-gallery-panel .tg-sheet .tg-cards { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  pg-theme-gallery-panel .tg-sheet .tg-cards[data-pair] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  pg-theme-gallery-panel .tg-ready { grid-template-columns: minmax(0, 264px) repeat(3, minmax(0, 196px)); justify-content: start; }
  pg-theme-gallery-panel .tg-ready[data-more] { grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); }
  pg-theme-gallery-panel[data-detail] .tg-ready { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  pg-theme-gallery-panel[data-detail] .tg-ready .tg-ready-head { grid-column: 1 / -1; }
}

@container (min-width: 1800px) {
  pg-theme-gallery-panel .tg-result-grid { grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
  pg-theme-gallery-panel .tg-body { grid-template-columns: 240px minmax(0, 1fr); }
  pg-theme-gallery-panel[data-detail] .tg-body { grid-template-columns: 240px minmax(0, 1fr) 470px; }
}
`;
