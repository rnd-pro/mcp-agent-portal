import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import '../MonitoringDashboard/monitoring-locales.js';

// The panel chrome names the view, so the pane header holds the refresh action only.
export default html`
<sn-section-header level="pane" process-inner-html="false">
  <sn-button slot="actions" ref="refreshBtn" title="${tPortal('text.refreshRuntimeStatus')}">
    <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
    ${tPortal('text.refresh')}
  </sn-button>
</sn-section-header>

<div class="rtc-main">
  <sn-banner ref="stateBanner" hidden></sn-banner>

  <div class="rtc-summary" ref="summaryGrid"></div>

  <sn-section-header heading="${tPortal('text.activeInstances')}" process-inner-html="false">
    <span slot="actions" class="rtc-updated" ref="updatedAt"></span>
  </sn-section-header>

  <sn-empty-state class="rtc-empty" ref="instanceEmpty" hidden></sn-empty-state>
  <div class="rtc-instance-list" ref="instanceGrid" ${{ itemize: 'instances', 'item-tag': 'rc-instance-item' }}></div>

  <rc-runtime-activation></rc-runtime-activation>
  <rc-desktop-release></rc-desktop-release>

  <section class="rtc-host">
    <sn-section-header heading="${tPortal('workspaces.title')}" process-inner-html="false">
      <sn-button slot="actions" ref="workspacesDryRun">${tPortal('workspaces.dryRun')}</sn-button>
    </sn-section-header>
    <div class="rtc-summary" ref="workspacesSummary"></div>
    <div class="rtc-summary-note" ref="workspacesDryRunResult"></div>
    <div class="rtc-instance-list" ref="workspacesList"></div>
  </section>

  <section class="rtc-host">
    <sn-section-header heading="${tPortal('host.title')}" process-inner-html="false">
      <span slot="actions" class="rtc-updated" ref="hostSampled"></span>
    </sn-section-header>
    <div class="rtc-summary" ref="hostSummary"></div>
    <div class="rtc-summary-note" ref="hostNotes"></div>
    <sn-section-header heading="${tPortal('monitor.trends')}"></sn-section-header>
    <div class="rtc-trends" ref="hostTrends"></div>
    <sn-section-header heading="${tPortal('monitor.processes')}"></sn-section-header>
    <div class="rtc-processes" ref="processes"></div>
    <sn-section-header heading="${tPortal('host.queue')}"></sn-section-header>
    <div class="rtc-instance-list" ref="hostQueue"></div>
    <sn-section-header heading="${tPortal('host.leases')}"></sn-section-header>
    <div class="rtc-instance-list" ref="hostLeases"></div>
    <sn-section-header heading="${tPortal('host.history')}"></sn-section-header>
    <div class="rtc-instance-list" ref="hostHistory"></div>
  </section>
</div>
`;
