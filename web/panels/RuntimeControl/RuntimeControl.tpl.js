import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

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

  <sn-section-header class="rtc-section-head" heading="${tPortal('text.activeInstances')}" process-inner-html="false">
    <span slot="actions" class="rtc-updated" ref="updatedAt"></span>
  </sn-section-header>

  <sn-empty-state class="rtc-empty" ref="instanceEmpty" hidden></sn-empty-state>
  <div class="rtc-instance-list" ref="instanceGrid" ${{ itemize: 'instances', 'item-tag': 'rc-instance-item' }}></div>
</div>
`;
