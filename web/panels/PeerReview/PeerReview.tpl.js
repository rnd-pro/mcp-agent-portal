import { tPortal } from '../../common/localization.js';

// The panel chrome names the review, so the list pane is titled by its form and the detail pane by the feedback.
export default `
<sn-list-detail-shell process-inner-html="false"
  has-detail
  sidebar-title="${tPortal('text.initiateConsultation')}"
  sidebar-icon="forum"
  detail-title="${tPortal('peerReview.feedback')}"
  detail-icon="psychology"
>
  <div slot="list" class="pr-input-stack">
    <sn-card>
      <sn-field>
        <label slot="label" for="pr-context">${tPortal('text.context')}</label>
        <textarea id="pr-context" placeholder="${tPortal('peerReview.contextPlaceholder')}"></textarea>
      </sn-field>

      <sn-field>
        <label slot="label" for="pr-proposal">${tPortal('peerReview.proposal')}</label>
        <textarea id="pr-proposal" placeholder="${tPortal('peerReview.proposalPlaceholder')}"></textarea>
      </sn-field>

      <sn-button variant="primary" id="consult-btn"><span class="material-symbols-outlined" aria-hidden="true">psychology</span> ${tPortal('peerReview.request')}</sn-button>
    </sn-card>

    <sn-card>
      <sn-section-header slot="title" heading="${tPortal('text.iterationHistory')}"></sn-section-header>
      <sn-field>
        <textarea id="pr-history" aria-label="${tPortal('text.iterationHistory')}" placeholder="${tPortal('peerReview.historyPlaceholder')}"></textarea>
      </sn-field>
    </sn-card>
  </div>

  <sn-button slot="detail-actions" variant="icon" ref="refreshBtn" title="${tPortal('text.refreshTaskStatus')}" aria-label="${tPortal('text.refreshTaskStatus')}"><span class="material-symbols-outlined" aria-hidden="true">refresh</span></sn-button>

  <sn-card slot="detail" class="pr-card-full">
    <sn-banner id="pr-status-banner" hidden></sn-banner>

    <div id="pr-feedback" class="pr-feedback-body">
      <sn-empty-state>${tPortal('peerReview.empty')}</sn-empty-state>
    </div>
  </sn-card>
</sn-list-detail-shell>
`;
