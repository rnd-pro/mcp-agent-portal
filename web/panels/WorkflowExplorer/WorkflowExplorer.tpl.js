import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

// The panel chrome names the workflows, so the list header holds its refresh action and the detail header the selection.
export default html`
<sn-list-detail-shell process-inner-html="false"
  detail-icon="schema"
  detail-description="${tPortal('text.workflowDiagramSteps')}"
  ${{
    '@detail-title': 'selectedWorkflowName',
    '@has-detail': 'hasSelectedWorkflow',
  }}
>
  <sn-button slot="sidebar-actions" variant="icon" ref="refreshBtn" title="${tPortal('text.refresh')}" aria-label="${tPortal('text.refresh')}">
    <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
  </sn-button>
  <div slot="list" ref="workflowList" ${{ itemize: 'workflows', 'item-tag': 'we-workflow-item' }}></div>
  <sn-empty-state process-inner-html="false" slot="list-empty" ${{ hidden: '!workflowListEmptyText' }}>{{workflowListEmptyText}}</sn-empty-state>
  <div slot="detail">
    <sn-empty-state ${{ hidden: 'hasSteps' }}>${tPortal('text.noWorkflowSteps')}</sn-empty-state>
    <div ref="stepsList" ${{ itemize: 'steps', 'item-tag': 'we-workflow-step' }}></div>
  </div>
  <sn-empty-state process-inner-html="false" slot="detail-empty">{{mainEmptyText}}</sn-empty-state>
</sn-list-detail-shell>
`;
