import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export default html`
<div class="ctx-shell">
  <sn-section-header level="pane" process-inner-html="false" heading="${tPortal('text.trackedContext')}">
    <sn-button slot="actions" variant="icon" title="${tPortal('text.refresh')}" aria-label="${tPortal('text.refresh')}" ${{ onclick: 'onRefresh' }}>
      <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
    </sn-button>
  </sn-section-header>
  <div class="ctx-file-list" ref="fileList">
    <sn-empty-state process-inner-html="false" ${{ '@hidden': '!emptyMessage', className: 'emptyClass' }}>
      <span ${{ textContent: 'emptyMessage' }}></span>
    </sn-empty-state>
    <div class="ctx-file-items" ${{ '@hidden': '!hasFiles', itemize: 'files', 'item-tag': 'pg-active-context-item' }}></div>
  </div>
</div>
`;
