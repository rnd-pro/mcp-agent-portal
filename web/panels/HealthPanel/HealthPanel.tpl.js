import { html } from '@symbiotejs/symbiote';

export default html`
  <div class="pg-health-content" ref="content">
    <sn-empty-state process-inner-html="false" ${{ '@hidden': '!showEmpty', className: 'emptyClass' }}>
      <span ${{ textContent: 'emptyMessage' }}></span>
    </sn-empty-state>
    <div class="pg-health-grid" ${{ '@hidden': 'showEmpty' }}>
      <sn-card process-inner-html="false" class="pg-health-score-card">
        <div ${{ className: 'scoreClassName', textContent: 'scoreText' }}></div>
        <div class="pg-health-score-label" ${{ textContent: 'gradeLabel' }}></div>
      </sn-card>
      <div class="pg-health-cards" ${{ itemize: 'metricCards', 'item-tag': 'pg-health-metric-card' }}></div>
    </div>
    <sn-banner process-inner-html="false" variant="info" ${{ '@hidden': '!noteText' }}>
      <span class="material-symbols-outlined">info</span>
      <span ${{ textContent: 'noteText' }}></span>
    </sn-banner>
  </div>
`;
