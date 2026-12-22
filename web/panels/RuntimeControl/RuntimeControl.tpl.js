import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import '../MonitoringDashboard/monitoring-locales.js';

// The panel chrome names the view, so the pane header holds the refresh action only.
export default html`
<sn-section-header level="pane" process-inner-html="false">
  <sn-button slot="actions" ref="refreshBtn" process-inner-html="false" title="${tPortal('text.refreshRuntimeStatus')}" ${{ onclick: 'onRefresh' }}>
    <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
    ${tPortal('text.refresh')}
  </sn-button>
</sn-section-header>

<div class="rtc-main">
  <sn-banner ref="stateBanner" hidden></sn-banner>

  <div class="rtc-summary" ${{ itemize: 'summaryCards', 'item-tag': 'rc-summary-card' }}></div>

  <sn-section-header heading="${tPortal('text.activeInstances')}" process-inner-html="false">
    <span slot="actions" class="rtc-updated" ${{ textContent: 'updatedAtText' }}></span>
  </sn-section-header>

  <sn-empty-state class="rtc-empty" ${{ textContent: 'instanceEmptyText', '@hidden': 'hideInstanceEmpty' }}></sn-empty-state>
  <div class="rtc-instance-list" ref="instanceGrid" ${{ itemize: 'instances', 'item-tag': 'rc-instance-item' }}></div>

  <rc-runtime-activation></rc-runtime-activation>
  <rc-desktop-release></rc-desktop-release>

  <rc-workspaces-view ref="workspacesView"></rc-workspaces-view>
  <rc-host-resources ref="hostView"></rc-host-resources>
</div>
`;
