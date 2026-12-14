import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export default html`
<sn-list-detail-shell process-inner-html="false"
  sidebar-title="${tPortal('text.changes')}"
  sidebar-icon="difference"
  detail-icon="description"
  ${{ '@detail-title': 'detailTitle', '@detail-description': 'detailDescription', '@has-detail': 'hasSelection' }}
>
  <sn-button slot="sidebar-actions" variant="icon" title="${tPortal('text.refresh')}" ${{ onclick: 'onRefresh' }}>
    <span class="material-symbols-outlined">refresh</span>
  </sn-button>
  <div slot="list" class="change-list" ${{ '@aria-busy': 'listBusyAttr' }}>
    <p class="list-status" role="status" ${{ '@hidden': '!listStatusText' }}>
      <sn-spinner ${{ '@hidden': '!listBusy' }}></sn-spinner>
      <span ${{ textContent: 'listStatusText' }}></span>
    </p>
    <div class="groups" ${{ itemize: 'groups', 'item-tag': 'pg-git-change-group' }}></div>
  </div>
  <div slot="detail" class="change-detail" ${{ '@aria-busy': 'detailBusyAttr' }}>
    <sn-banner process-inner-html="false" variant="warning" ${{ hidden: '!diffNotice' }}>{{diffNotice}}</sn-banner>
    <sn-empty-state process-inner-html="false" ${{ hidden: '!diffEmptyText' }}>{{diffEmptyText}}</sn-empty-state>
    <sn-source-diff readonly ref="diff" ${{ hidden: '!hasDiff' }}></sn-source-diff>
  </div>
  <sn-empty-state process-inner-html="false" slot="detail-empty" ${{ hidden: '!detailEmptyText' }}>{{detailEmptyText}}</sn-empty-state>
</sn-list-detail-shell>
<pg-review-set ref="review" hidden></pg-review-set>
`;
