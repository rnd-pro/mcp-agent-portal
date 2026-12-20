import { PORTAL_THEME_ATTRIBUTES } from '../common/theme-defaults.js';

export default /* html */ `
<header class="app-topbar">
  <div class="topbar-left">
    <span class="material-symbols-outlined app-title-icon">hub</span>
    <span class="app-title">Agent Portal</span>
    <span class="app-env-badge" ref="envBadge" hidden></span>
  </div>
  <div class="topbar-center">
    <span class="material-symbols-outlined topbar-project-icon">folder_open</span>
    <span id="active-project-path">Workspace not selected</span>
  </div>
  <div class="topbar-right">
    <button ref="saveRetry" class="ui-save-retry" type="button" hidden></button>
    <details class="host-controls" ref="hostControls">
      <summary><span class="material-symbols-outlined" aria-hidden="true">tune</span><span data-label="controls">Resources</span></summary>
      <div class="host-settings">
        <label><span data-label="group"></span><select disabled></select></label>
        <a href="#resource-groups" data-label="edit"></a>
        <span data-group-status role="status"></span>
        <span data-quota></span>
        <label><span><span data-label="budget"></span> <output></output></span>
          <input type="range" min="0" max="100" step="1" disabled>
        </label>
        <span data-usage></span>
        <span data-budget-status role="status"></span>
      </div>
    </details>
    <cascade-theme-widget ${PORTAL_THEME_ATTRIBUTES}></cascade-theme-widget>
  </div>
</header>
<project-tabs show-list></project-tabs>
<div id="main-layout" class="app-workspace" data-workspace-host></div>
`;
