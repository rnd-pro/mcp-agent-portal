import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

// The panel chrome names the review, so the list pane is titled by its form and the detail pane by the feedback.
export default html`
<sn-list-detail-shell process-inner-html="false"
  has-detail
  sidebar-title="${tPortal('text.initiateConsultation')}"
  sidebar-icon="forum"
  detail-title="${tPortal('peerReview.feedback')}"
  detail-icon="psychology"
>
  <div slot="list" class="pr-input-stack">
    <sn-card process-inner-html="false">
      <sn-field>
        <label slot="label" for="pr-context">${tPortal('text.context')}</label>
        <textarea id="pr-context" placeholder="${tPortal('peerReview.contextPlaceholder')}"></textarea>
      </sn-field>

      <sn-field>
        <label slot="label" for="pr-proposal">${tPortal('peerReview.proposal')}</label>
        <textarea id="pr-proposal" placeholder="${tPortal('peerReview.proposalPlaceholder')}"></textarea>
      </sn-field>

      <sn-button
        process-inner-html="false"
        variant="primary"
        id="consult-btn"
        ${{ '@disabled': 'consultDisabled', onclick: 'onConsult' }}
      >
        <span aria-hidden="true" ${{ className: 'consultIconClass', textContent: 'consultIcon' }}></span>
        <span> </span>
        <span ${{ textContent: 'consultLabel' }}></span>
      </sn-button>
    </sn-card>

    <sn-card>
      <sn-section-header slot="title" heading="${tPortal('text.iterationHistory')}"></sn-section-header>
      <sn-field>
        <textarea id="pr-history" aria-label="${tPortal('text.iterationHistory')}" placeholder="${tPortal('peerReview.historyPlaceholder')}"></textarea>
      </sn-field>
    </sn-card>
  </div>

  <sn-button slot="detail-actions" variant="icon" ref="refreshBtn" title="${tPortal('text.refreshTaskStatus')}" aria-label="${tPortal('text.refreshTaskStatus')}"><span class="material-symbols-outlined" aria-hidden="true">refresh</span></sn-button>

  <sn-card process-inner-html="false" slot="detail" class="pr-card-full">
    <sn-banner process-inner-html="false" id="pr-status-banner" ${{ '@hidden': 'bannerHidden', '@variant': 'bannerVariant' }}>
      <span class="material-symbols-outlined" ${{ textContent: 'bannerIcon' }}></span>
      <span ${{ textContent: 'bannerMessage' }}></span>
      <sn-button size="sm" ${{ '@hidden': '!bannerHasRetry', onclick: 'onBannerRetry' }}>${tPortal('text.retry')}</sn-button>
    </sn-banner>

    <div id="pr-feedback" class="pr-feedback-body">
      <sn-empty-state ${{ '@hidden': '!showEmptyFeedback' }}>${tPortal('peerReview.empty')}</sn-empty-state>
      <div class="pr-verdict-row" ${{ '@hidden': '!hasFeedback' }}>
        <sn-badge process-inner-html="false" class="pr-verdict-badge" ${{ '@variant': 'verdictClass' }}>
          <span ${{ textContent: 'verdictLabel' }}></span>
        </sn-badge>
      </div>
      <div class="sm-markdown-preview pr-result-preview" ${{ '@hidden': '!hasFeedback' }}>
        <pre class="pr-result-text" ${{ textContent: 'resultText' }}></pre>
      </div>
    </div>
  </sn-card>
</sn-list-detail-shell>
`;
