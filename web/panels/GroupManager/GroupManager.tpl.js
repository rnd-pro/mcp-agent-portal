import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { RESOURCE_SECTIONS } from './resource-sections.js';

const sectionButtons = RESOURCE_SECTIONS
  .map((section) => `<button type="button" value="${section}">${tPortal(`resourceNav.section.${section}`)}</button>`)
  .join('');

// The panel chrome names the editor, so the pane header holds the section switch, the pinned scope, the unsaved
// sections and the group actions. Each section's editor keeps its own Save.
export default html`
<div class="gm-root">
  <sn-section-header level="pane" process-inner-html="false">
    <sn-segmented-control class="gm-sections" ref="sections" value="groups">${sectionButtons}</sn-segmented-control>
    <span class="gm-status" ref="status" role="status"></span>
    <sn-tag slot="actions" variant="neutral" class="gm-scope" ref="scope" hidden></sn-tag>
    <sn-badge slot="actions" variant="warning" ref="unsaved" hidden></sn-badge>
    <sn-button slot="actions" variant="icon" class="gm-group-action" title="${tPortal('groups.new')}" aria-label="${tPortal('groups.new')}" ref="newBtn"><span class="material-symbols-outlined" aria-hidden="true">add</span></sn-button>
    <sn-button slot="actions" variant="icon" class="gm-group-action" title="${tPortal('text.refresh')}" aria-label="${tPortal('text.refresh')}" ref="refreshBtn"><span class="material-symbols-outlined" aria-hidden="true">refresh</span></sn-button>
  </sn-section-header>
  <sn-banner variant="info" ref="sectionNote" hidden></sn-banner>
  <sn-async-state ref="region" process-inner-html="false" state="loading">
    <div class="gm-group-tabs" ${{ ref: 'groupTabs', '@hidden': 'hideGroupTabs' }}>
      <sn-segmented-control process-inner-html="false" ${{ ref: 'groupTabControl', itemize: 'groupTabItems', 'item-tag': 'pg-gm-group-tab' }}></sn-segmented-control>
      <div class="gm-group-tabs-actions" ${{ '@hidden': '!hasActiveGroup' }}>
        <sn-badge variant="success" ${{ '@hidden': '!isActiveGroupHostActive' }}>${tPortal('groupBoard.active')}</sn-badge>
        <sn-button size="sm" variant="ghost" ${{ '@hidden': 'isActiveGroupHostActive', onclick: 'onSetHostActiveGroup' }}>${tPortal('groupBoard.setActive')}</sn-button>
        <sn-button size="sm" variant="ghost" ${{ onclick: 'onAddRoleColumn' }}>${tPortal('groupBoard.addRole')}</sn-button>
        <sn-button size="sm" variant="ghost" ${{ onclick: 'onCloneGroup' }}>${tPortal('hostControl.clone')}</sn-button>
        <sn-button size="sm" variant="ghost" ${{ '@hidden': '!canModifyActiveGroup', onclick: 'onRenameGroup' }}>${tPortal('hostControl.rename')}</sn-button>
        <sn-button process-inner-html="false" variant="icon" class="gm-column-delete" ${{ '@hidden': '!canModifyActiveGroup', '@title': 'activeDeleteTitle', '@data-delete-armed': 'activeDeleteArmedAttr', onclick: 'onDeleteActiveGroup' }}><span class="material-symbols-outlined" ${{ textContent: 'activeDeleteIcon' }}></span></sn-button>
      </div>
    </div>
    <div class="gm-agents" ${{ ref: 'groupAgents', '@hidden': 'hideGroupAgents' }}>
      <sn-section-header ${{ '@heading': 'groupAgentsHeading' }}></sn-section-header>
      <div class="gm-agent-list gm-agent-list-pool" ${{ '@data-agent-drop-group': 'groupAgentsDropGroup' }}>
        <div class="gm-agent-items" ${{ itemize: 'groupAgentItems', 'item-tag': 'pg-gm-agent-card' }}></div>
        <div class="gm-agent-empty" ${{ '@hidden': 'hasGroupAgents' }}>${tPortal('groupBoard.dropAgents')}</div>
      </div>
    </div>
    <div class="gm-agents" ${{ ref: 'unassigned', '@hidden': 'hideUnassigned' }}>
      <sn-section-header heading="${tPortal('groups.unassignedAgents')}"></sn-section-header>
      <div class="gm-agent-list gm-agent-list-pool" ${{ '@data-agent-drop-group': 'unassignedDropGroup' }}>
        <div class="gm-agent-items" ${{ itemize: 'unassignedAgentItems', 'item-tag': 'pg-gm-agent-card' }}></div>
        <div class="gm-agent-empty" ${{ '@hidden': 'hasUnassignedAgents' }}>${tPortal('groupBoard.dropAgents')}</div>
      </div>
    </div>
    <sn-kanban-board class="gm-board" ref="board" label="${tPortal('groupBoard.label')}"></sn-kanban-board>
  </sn-async-state>
  <pg-resource-policy ref="policy" hidden></pg-resource-policy>
  <pg-isolation-view ref="isolation" hidden></pg-isolation-view>
  <pg-routing-simulator ref="simulator" hidden></pg-routing-simulator>
</div>
`;
