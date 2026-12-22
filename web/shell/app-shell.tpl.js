import { html } from '@symbiotejs/symbiote';
import { PORTAL_THEME_ATTRIBUTES } from '../common/theme-defaults.js';

export default html`
<div id="version-warning-banner" class="app-version-banner" role="alert" hidden ${{
    '@hidden': 'versionBannerHidden',
    onclick: 'onVersionReload',
  }}>
  <span class="material-symbols-outlined app-version-banner-icon" aria-hidden="true">warning</span>
  <span ${{ textContent: 'versionBannerPrefix' }}></span>
  <a href="#" class="app-version-banner-link" ${{ textContent: 'versionBannerAction', onclick: 'onVersionReload' }}></a>
  <span>.</span>
</div>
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
    <sn-button ref="saveRetry" class="shell-save-retry" size="sm" process-inner-html="false" hidden ${{
    '@hidden': 'saveRetryHidden',
    '@title': 'saveRetryTitle',
    onclick: 'onSaveRetry',
  }}><span ${{ textContent: 'saveRetryLabel' }}></span></sn-button>
    <details class="desktop-update-control" ref="desktopUpdate" hidden>
      <summary>
        <span class="material-symbols-outlined" data-update-icon aria-hidden="true">info</span>
        <span data-update-badge></span>
      </summary>
      <div class="desktop-update-popover">
        <div class="desktop-update-title" data-update-title></div>
        <div class="desktop-update-meta" data-update-meta></div>
        <div class="desktop-update-meta" data-update-checked></div>
        <div class="desktop-update-warning" data-update-warning hidden></div>
        <pre class="desktop-update-notes" data-update-notes hidden></pre>
        <div class="desktop-update-status" data-update-status role="status"></div>
        <div class="desktop-update-error" data-update-error role="alert" hidden></div>
        <div class="desktop-update-actions">
          <sn-button size="sm" class="desktop-update-btn" data-action="check"><span data-label></span></sn-button>
          <sn-button size="sm" class="desktop-update-btn" variant="primary" data-action="prepare" hidden><span data-label></span></sn-button>
          <sn-button size="sm" class="desktop-update-btn" variant="primary" data-action="install" hidden><span data-label></span></sn-button>
          <sn-button size="sm" class="desktop-update-btn" data-action="defer" hidden><span data-label></span></sn-button>
          <sn-button size="sm" class="desktop-update-btn" data-action="retry" hidden><span data-label></span></sn-button>
        </div>
        <a href="#runtime" data-action="open-runtime"></a>
      </div>
    </details>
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
