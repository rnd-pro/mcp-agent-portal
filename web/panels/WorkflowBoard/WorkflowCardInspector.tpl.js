import { html } from '@symbiotejs/symbiote';

export default html`
<div class="wci-shell">
  <header class="wci-header">
    <span class="wci-spinner" ref="spinner" hidden aria-hidden="true"></span>
    <span class="wci-title" ref="title"></span>
    <span class="wci-badge" ref="statusBadge" hidden></span>
    <span class="wci-badge" ref="resolutionBadge" hidden></span>
  </header>
  <div class="wci-empty" ref="empty"></div>
  <div class="wci-content" ref="content" hidden>
    <section class="wci-agent" ref="agentSection">
      <span class="wci-agent-dot" aria-hidden="true"></span>
      <span class="wci-agent-name" ref="agentName"></span>
      <button type="button" class="wci-chat-btn" ref="chatBtn" hidden></button>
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
      <div class="wci-section-label" ref="lblDecision"></div>
      <div class="wci-decision-question" ref="decisionQuestion"></div>
      <div class="wci-decision-options" ref="decisionOptions"></div>
      <textarea class="wci-decision-text" ref="decisionText" rows="2"></textarea>
      <div class="wci-decision-actions">
        <button type="button" class="wci-decision-btn wci-decision-send" ref="decisionSendBtn"></button>
      </div>
      <div class="wci-decision-status" ref="decisionStatus" role="status" hidden></div>
    </section>
    <section class="wci-section wci-audit-section" ref="auditSection" hidden>
      <div class="wci-section-label" ref="lblAudit"></div>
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
      <div class="wci-section-label" ref="lblControls"></div>
      <div ref="controlsHost"></div>
    </section>
    <section class="wci-section" ref="executionSection" hidden>
      <div class="wci-section-label" ref="lblExecution"></div>
      <div ref="executionFacts"></div>
    </section>
    <section class="wci-section" ref="reviewSection" hidden>
      <div class="wci-section-label" ref="lblReview"></div>
      <pg-card-review ref="review"></pg-card-review>
    </section>
    <sn-async-state ref="detailRegion" process-inner-html="false">
      <section class="wci-section" ref="runsSection" hidden>
        <div class="wci-section-label" ref="lblRuns"></div>
        <ul class="wci-runs-list" ref="runsList"></ul>
      </section>
      <section class="wci-section" ref="historySection" hidden>
        <div class="wci-section-label" ref="lblHistory"></div>
        <ul class="wci-history-list" ref="historyList"></ul>
      </section>
    </sn-async-state>
    <section class="wci-section wci-body-section">
      <div class="wci-section-label" ref="lblBody"></div>
      <code-block class="wci-view" ref="viewer"></code-block>
    </section>
  </div>
</div>
`;
