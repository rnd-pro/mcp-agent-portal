export default `
<div class="gm-root">
  <div class="gm-toolbar">
    <div class="gm-title"><span class="material-symbols-outlined">groups</span> Resource Groups</div>
    <span class="gm-status" ref="status" role="status"></span>
    <sn-button title="Models per stage, inherited values, launch checks, context and delegation limits" aria-pressed="false" ref="policyBtn"><span class="material-symbols-outlined">tune</span>Resource policy</sn-button>
    <sn-button variant="icon" title="New Group" ref="newBtn"><span class="material-symbols-outlined">add</span></sn-button>
    <sn-button variant="icon" title="Refresh" ref="refreshBtn"><span class="material-symbols-outlined">refresh</span></sn-button>
  </div>
  <sn-async-state ref="region" process-inner-html="false" state="loading">
    <div class="gm-unassigned" ref="unassigned" hidden></div>
    <sn-kanban-board class="gm-board" ref="board" label="Resource groups"></sn-kanban-board>
  </sn-async-state>
  <pg-resource-policy ref="policy" hidden></pg-resource-policy>
</div>
`;
