import { html } from '@symbiotejs/symbiote';

// The panel chrome names the view, so the pane header holds the project filter and refresh only.
export default html`
<div class="at-shell">
  <sn-section-header level="pane" process-inner-html="false">
    <sn-button slot="actions" ${{ hidden: 'hideShowAll', onclick: 'onShowAll', textContent: 'showAllLabel' }}></sn-button>
    <select slot="actions" ref="projectFilter" ${{ hidden: 'hideProjectFilter', '@aria-label': 'projectFilterLabel', '@title': 'projectFilterLabel' }}></select>
    <sn-button slot="actions" ref="refreshBtn" process-inner-html="false"><span class="material-symbols-outlined" aria-hidden="true">refresh</span> <span ${{ textContent: 'refreshText' }}></span></sn-button>
  </sn-section-header>
  <div class="at-main" ref="contentGrid">
    <sn-empty-state ref="emptyState"></sn-empty-state>
    <div ref="taskGrid" ${{ itemize: 'tasks', 'item-tag': 'at-task-card' }}></div>
  </div>
</div>
`;
