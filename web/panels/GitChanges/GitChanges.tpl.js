import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export default html`
<sn-list-detail-shell process-inner-html="false"
  detail-icon="description"
  ${{ '@detail-title': 'detailTitle', '@detail-description': 'detailDescription', '@has-detail': 'hasSelection' }}
>
  <sn-button slot="sidebar-actions" variant="icon" aria-label="${tPortal('text.refreshChanges')}" title="${tPortal('text.refreshChanges')}" ${{ onclick: 'onRefresh' }}>
    <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
  </sn-button>
  <div slot="list" class="change-list" ${{ '@aria-busy': 'listBusyAttr' }}>
    <p class="list-status" role="status" ${{ '@hidden': '!listStatusText' }}>
      <sn-spinner ${{ '@hidden': '!listBusy' }}></sn-spinner>
      <span ${{ textContent: 'listStatusText' }}></span>
    </p>
    <div class="groups" ${{ itemize: 'groups', 'item-tag': 'pg-git-change-group' }}></div>
  </div>
  <sn-async-state
    slot="detail"
    class="change-detail"
    process-inner-html="false"
    retry-text="${tPortal('text.retry')}"
    ${{ '@state': 'diffState', '@failed-text': 'diffFailedText', '@error-text': 'diffErrorText', '@status-text': 'diffStatusText' }}>
    <sn-banner process-inner-html="false" variant="warning" ${{ hidden: '!diffNotice' }}>{{diffNotice}}</sn-banner>
    <sn-empty-state process-inner-html="false" ${{ hidden: '!diffEmptyText' }}>{{diffEmptyText}}</sn-empty-state>
    <sn-source-diff readonly ref="diff" ${{ hidden: '!hasDiff' }}></sn-source-diff>
  </sn-async-state>
  <sn-empty-state process-inner-html="false" slot="detail-empty" ${{ hidden: '!detailEmptyText' }}>{{detailEmptyText}}</sn-empty-state>
</sn-list-detail-shell>
<pg-review-set ref="review" hidden></pg-review-set>
`;
