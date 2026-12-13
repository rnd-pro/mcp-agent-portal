import { html } from '@symbiotejs/symbiote';

export default html`
<div class="at-shell">
  <div class="at-header">
    <div class="at-title"><span class="material-symbols-outlined">memory</span> <span ${{ textContent: 'titleText' }}></span></div>
    <div class="at-tools">
      <select ref="projectFilter" ${{ hidden: 'hideProjectFilter', '@aria-label': 'projectFilterLabel', '@title': 'projectFilterLabel' }}></select>
      <sn-button ref="refreshBtn" process-inner-html="false"><span class="material-symbols-outlined">refresh</span> <span ${{ textContent: 'refreshText' }}></span></sn-button>
    </div>
  </div>
  <div class="at-main" ref="contentGrid">
    <sn-empty-state ref="emptyState"></sn-empty-state>
    <div ref="taskGrid" ${{ itemize: 'tasks', 'item-tag': 'at-task-card' }}></div>
  </div>
</div>
`;
