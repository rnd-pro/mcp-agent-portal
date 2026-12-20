import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

// The panel chrome names the pipelines, so the list header holds its actions and the detail header the selection.
export default html`
<sn-list-detail-shell process-inner-html="false"
  detail-icon="schema"
  ${{
    '@detail-title': 'selectedPipelineName',
    '@detail-description': 'selectedPipelineDescription',
    '@has-detail': 'hasDetail',
  }}
>
  <sn-button slot="sidebar-actions" variant="icon" title="${tPortal('text.createNewPipeline')}" aria-label="${tPortal('text.createNewPipeline')}" ref="newBtn"><span class="material-symbols-outlined" aria-hidden="true">add</span></sn-button>
  <sn-button slot="sidebar-actions" variant="icon" title="${tPortal('text.refresh')}" aria-label="${tPortal('text.refresh')}" ref="refreshBtn"><span class="material-symbols-outlined" aria-hidden="true">refresh</span></sn-button>
  <div slot="list">
    <sn-empty-state ref="pipelineState">${tPortal('text.loadingDots')}</sn-empty-state>
    <div ref="pipelineList" ${{ itemize: 'pipelines', 'item-tag': 'pm-pipeline-item' }}></div>
  </div>
  <sn-button slot="detail-actions" class="pm-run" variant="primary" ${{ onclick: 'runSelectedPipeline', hidden: '!hasPipelineDetail', '@loading': 'runningPipeline' }}>
    <span class="material-symbols-outlined" aria-hidden="true">play_arrow</span>
    ${tPortal('text.runPipeline')}
  </sn-button>
  <div slot="detail" class="pm-detail">
    <div class="pm-detail-section" ${{ hidden: '!hasPipelineDetail' }}>
      <sn-empty-state ${{ hidden: 'hasSteps' }}>${tPortal('text.noPipelineSteps')}</sn-empty-state>
      <div class="pm-steps" ${{ itemize: 'steps', 'item-tag': 'pm-pipeline-step' }}></div>
    </div>
    <div class="pm-detail-section pm-detail-desc" ${{ hidden: '!hasCreateDetail' }}>${tPortal('text.createPipelineDescription')}</div>
  </div>
  <sn-empty-state process-inner-html="false" slot="detail-empty">{{mainEmptyText}}</sn-empty-state>
</sn-list-detail-shell>
`;
