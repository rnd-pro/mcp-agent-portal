import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

// The panel chrome names the view, so the pane header carries the description only.
export default html`
<div class="topo-main">
  <sn-section-header level="pane" description="${tPortal('topology.description')}"></sn-section-header>
  <div class="topo-body">
    <sn-data-table ref="dataTable"></sn-data-table>
  </div>
</div>
`;
