import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export default html`
<div class="wci-shell">
  <sn-section-header level="pane" ref="header" process-inner-html="false">
    <span class="wci-spinner" ref="spinner" hidden aria-hidden="true"></span>
    <span class="wci-badge" ref="statusBadge" hidden></span>
    <span class="wci-badge" ref="resolutionBadge" hidden></span>
  </sn-section-header>
  <div class="wci-empty" ref="empty"></div>
  <pg-improvement-proposals ref="proposals" hidden></pg-improvement-proposals>
  <div class="wci-content" ref="content" hidden>
    <section class="wci-agent" ref="agentSection">
      <span class="wci-agent-dot" aria-hidden="true"></span>
      <span class="wci-agent-name" ref="agentName"></span>
      <sn-button class="wci-chat-btn" size="sm" ref="chatBtn" hidden process-inner-html="false">
        <span ref="chatBtnLabel"></span>
      </sn-button>
    </section>
    <section class="wci-metrics">
      <div class="wci-metric">
        <span class="wci-metric-label" ref="lblStatus"></span>
        <span class="wci-metric-value" ref="mStatus">—</span>
      </div>
      <div class="wci-metric">
        <span class="wci-metric-label" ref="lblDuration"></span>
        <span class="wci-metric-value" ref="mDuration">—</span>
      </div>
      <div class="wci-metric">
        <span class="wci-metric-label" ref="lblTokens"></span>
        <span class="wci-metric-value" ref="mTokens">—</span>
      </div>
    </section>
    <div class="wci-held" ref="heldNotice" hidden></div>
    <section class="wci-section wci-decision-section" ref="decisionSection" hidden>
      <sn-section-header heading="${tPortal('inspector.decision')}"></sn-section-header>
      <div class="wci-decision-question" ref="decisionQuestion"></div>
      <div class="wci-decision-options" ref="decisionOptions" ${{ itemize: 'decisionOptions', 'item-tag': 'pg-wci-decision-option' }}></div>
      <textarea class="wci-decision-text" ref="decisionText" rows="2"></textarea>
      <div class="wci-decision-actions">
        <sn-button class="wci-decision-btn wci-decision-send" variant="primary" size="sm" ref="decisionSendBtn" process-inner-html="false">
          <span ref="decisionSendLabel"></span>
        </sn-button>
      </div>
      <div class="wci-decision-status" ref="decisionStatus" role="status" hidden></div>
    </section>
    <section class="wci-section wci-audit-section" ref="auditSection" hidden>
      <sn-section-header ref="lblAudit" heading="${tPortal('inspector.audit')}"></sn-section-header>
      <div class="wci-audit-verdict">
        <span class="wci-badge" ref="auditBadge"></span>
        <span class="wci-audit-by" ref="auditBy" hidden></span>
      </div>
      <div class="wci-audit-reason" ref="auditReason" hidden></div>
      <div class="wci-audit-returned" ref="auditReturned" hidden></div>
      <div class="wci-audit-detail" ref="auditDetail" hidden></div>
      <div class="wci-audit-next" ref="auditNext" hidden></div>
    </section>
    <section class="wci-section" ref="controlsSection">
      <sn-section-header heading="${tPortal('controls.title')}"></sn-section-header>
      <div ref="controlsHost"></div>
    </section>
    <section class="wci-section" ref="executionSection" hidden>
      <sn-section-header heading="${tPortal('inspector.execution')}"></sn-section-header>
      <div ref="executionFacts" ${{ itemize: 'executionGroups', 'item-tag': 'pg-wci-execution-group' }}></div>
    </section>
    <section class="wci-section" ref="reviewSection" hidden>
      <sn-section-header heading="${tPortal('review.card.label')}"></sn-section-header>
      <pg-card-review ref="review"></pg-card-review>
    </section>
    <section class="wci-section">
      <sn-section-header heading="${tPortal('artifacts.title')}"></sn-section-header>
      <pg-card-artifacts ref="artifacts"></pg-card-artifacts>
    </section>
    <sn-async-state ref="detailRegion" process-inner-html="false">
      <section class="wci-section" ref="runsSection" hidden>
        <sn-section-header heading="${tPortal('inspector.runs')}"></sn-section-header>
        <ul class="wci-runs-list" ref="runsList" ${{ itemize: 'runsItems', 'item-tag': 'pg-wci-run-item' }}></ul>
      </section>
      <section class="wci-section" ref="historySection" hidden>
        <sn-section-header heading="${tPortal('inspector.history')}"></sn-section-header>
        <ul class="wci-history-list" ref="historyList" ${{ itemize: 'historyItems', 'item-tag': 'pg-wci-history-item' }}></ul>
      </section>
    </sn-async-state>
    <section class="wci-section wci-body-section">
      <sn-section-header heading="${tPortal('inspector.details')}"></sn-section-header>
      <code-block class="wci-view" ref="viewer"></code-block>
    </section>
  </div>
</div>
`;
