import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

// The panel chrome names the explorer, so the panes name their content: the servers and the selected server's tools.
export default html`
<sn-list-detail-shell process-inner-html="false"
  sidebar-title="${tPortal('text.mcpServers')}"
  sidebar-icon="dns"
  detail-title="${tPortal('text.tools')}"
  detail-icon="build"
  ${{
    '@detail-description': 'selectedServerName',
    '@has-detail': 'hasSelectedServer',
  }}
>
  <div slot="list" ref="serverList" ${{ itemize: 'servers', 'item-tag': 'te-server-item' }}></div>
  <sn-empty-state process-inner-html="false" slot="list-empty" ${{ hidden: '!serversEmptyText' }}>{{serversEmptyText}}</sn-empty-state>
  <div slot="detail" class="te-detail">
    <div class="te-tools-grid" ref="toolsGrid" ${{ itemize: 'tools', 'item-tag': 'te-tool-card' }}></div>
    <sn-empty-state process-inner-html="false" ${{ hidden: '!toolsEmptyText' }}>{{toolsEmptyText}}</sn-empty-state>
  </div>
  <sn-empty-state process-inner-html="false" slot="detail-empty">{{mainEmptyText}}</sn-empty-state>
</sn-list-detail-shell>
`;
