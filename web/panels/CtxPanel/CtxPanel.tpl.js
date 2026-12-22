import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export default html`
  <div class="pg-ctx-outline" ref="outline">
    <div class="pg-outline-section" ${{ '@hidden': '!hasOutline' }}>
      <sn-section-header
        icon="account_tree"
        heading="${tPortal('graph.info.exports')}"
        ${{ '@description': 'outlineCount' }}
      ></sn-section-header>
      <div class="pg-outline-list" ${{ itemize: 'outlineItems', 'item-tag': 'pg-ctx-outline-item' }}></div>
    </div>
  </div>
  <sn-async-state class="pg-ctx-body" ref="region" process-inner-html="false" state="empty">
    <div ref="content" class="pg-ctx-lines" ${{ '@hidden': '!hasDocLines', itemize: 'docLines', 'item-tag': 'pg-ctx-line' }}></div>
    <code-block class="pg-ctx-raw" ref="rawCode" ${{ '@hidden': '!hasRawDocs' }}></code-block>
  </sn-async-state>
`;
