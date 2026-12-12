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
  <div slot="list" class="change-list" ${{ '@hidden': '!hasFiles' }}>
    <p class="summary">
      <span ${{ textContent: 'summaryText' }}></span>
      <span class="additions" ${{ textContent: 'totalAdditionsText' }}></span>
      <span class="deletions" ${{ textContent: 'totalDeletionsText' }}></span>
    </p>
    <p class="notice" ${{ textContent: 'listNotice', '@hidden': '!listNotice' }}></p>
    <section ${{ '@hidden': '!hasStaged' }}>
      <h4>${tPortal('text.changesStaged')}</h4>
      <div ${{ itemize: 'stagedFiles', 'item-tag': 'pg-git-change-item' }}></div>
    </section>
    <section ${{ '@hidden': '!hasUnstaged' }}>
      <h4>${tPortal('text.changesUnstaged')}</h4>
      <div ${{ itemize: 'unstagedFiles', 'item-tag': 'pg-git-change-item' }}></div>
    </section>
  </div>
  <div slot="detail" class="change-detail">
    <sn-banner process-inner-html="false" variant="warning" ${{ hidden: '!diffNotice' }}>{{diffNotice}}</sn-banner>
    <sn-empty-state process-inner-html="false" ${{ hidden: '!diffEmptyText' }}>{{diffEmptyText}}</sn-empty-state>
    <sn-source-diff readonly ref="diff" ${{ hidden: '!hasDiff' }}></sn-source-diff>
  </div>
  <sn-empty-state process-inner-html="false" slot="detail-empty">{{detailEmptyText}}</sn-empty-state>
</sn-list-detail-shell>
`;
