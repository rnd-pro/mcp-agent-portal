import { tPortal } from '../../common/localization.js';

// The panel chrome names the groups, so the pane header holds the save status and the actions only.
export default `
<div class="gm-root">
  <sn-section-header level="pane" process-inner-html="false">
    <span class="gm-status" ref="status" role="status"></span>
    <sn-button slot="actions" title="${tPortal('groups.policyTitle')}" aria-pressed="false" ref="policyBtn"><span class="material-symbols-outlined" aria-hidden="true">tune</span>${tPortal('settings.openPolicy')}</sn-button>
    <sn-button slot="actions" variant="icon" title="${tPortal('groups.new')}" aria-label="${tPortal('groups.new')}" ref="newBtn"><span class="material-symbols-outlined" aria-hidden="true">add</span></sn-button>
    <sn-button slot="actions" variant="icon" title="${tPortal('text.refresh')}" aria-label="${tPortal('text.refresh')}" ref="refreshBtn"><span class="material-symbols-outlined" aria-hidden="true">refresh</span></sn-button>
  </sn-section-header>
  <sn-async-state ref="region" process-inner-html="false" state="loading">
    <div class="gm-unassigned" ref="unassigned" hidden></div>
    <sn-kanban-board class="gm-board" ref="board" label="${tPortal('groupBoard.label')}"></sn-kanban-board>
  </sn-async-state>
  <pg-resource-policy ref="policy" hidden></pg-resource-policy>
</div>
`;
