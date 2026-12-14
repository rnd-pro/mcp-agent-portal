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
    <cascade-theme-widget ${PORTAL_THEME_ATTRIBUTES}></cascade-theme-widget>
  </div>
</header>
<project-tabs show-list></project-tabs>
<div id="main-layout" class="app-workspace" data-workspace-host></div>
`;
