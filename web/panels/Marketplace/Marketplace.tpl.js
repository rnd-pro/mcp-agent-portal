import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

// The panel chrome names the view, so the pane header holds the mode switch only.
export default html`
<sn-section-header level="pane" process-inner-html="false">
  <span class="mp-mode-toggle" ref="modeToggle">
    <sn-button variant="primary" class="active" data-mode="servers">${tPortal('text.mcpServers')}</sn-button>
    <sn-button data-mode="context">${tPortal('text.skillsRules')}</sn-button>
  </span>
</sn-section-header>

<div class="mp-mode-section" ref="serversSection">
  <div class="mp-toolbar">
    <div class="mp-tabs" ref="tabBar">
      <sn-button process-inner-html="false" variant="primary" class="mp-tab active" data-tab="installed"><span>${tPortal('text.installed')} (<span ref="serverCountBadge">{{serverCount}}</span>)</span></sn-button>
      <sn-button class="mp-tab" data-tab="catalog">${tPortal('text.catalog')}</sn-button>
      <sn-button class="mp-tab" data-tab="custom">${tPortal('text.custom')}</sn-button>
    </div>
    <sn-field process-inner-html="false" variant="compact" class="mp-search-field" ref="searchBar">
      <input type="search" class="mp-search-input" placeholder="${tPortal('text.searchServers')}" aria-label="${tPortal('text.searchServers')}" ref="searchInput" />
    </sn-field>
  </div>

  <div class="mp-form-status warning" role="status" ${{ textContent: 'managedWarning', hidden: '!managedWarning' }}></div>

  <div class="mp-scrollable">
    <div class="mp-tab-content" ref="installedTab">
      <sn-empty-state process-inner-html="false" ${{ '@hidden': '!installedEmptyMessage' }}>
        <span class="material-symbols-outlined" ${{ '@hidden': '!installedEmptyIcon', textContent: 'installedEmptyIcon' }}></span>
        <span ${{ textContent: 'installedEmptyMessage' }}></span>
      </sn-empty-state>
      <div class="mp-grid" ref="installedGrid" ${{ '@hidden': '!!installedEmptyMessage', itemize: 'installedItems', 'item-tag': 'mp-server-card' }}></div>
    </div>

    <div class="mp-tab-content" ref="catalogTab" hidden>
      <div ref="catalogContent" ${{ itemize: 'catalogSections', 'item-tag': 'mp-catalog-section' }}></div>
    </div>

    <div class="mp-tab-content" ref="customTab" hidden>
      <div class="mp-custom-form">
        <sn-section-header heading="${tPortal('text.installCustomMcpServer')}"></sn-section-header>
        <p class="mp-form-desc">${tPortal('marketplace.customDescription')}</p>

        <sn-field process-inner-html="false">
          <label>${tPortal('text.name')} <span class="mp-required">*</span></label>
          <input type="text" ref="customName" placeholder="my-server" />
        </sn-field>

        <sn-field process-inner-html="false">
          <label>${tPortal('runtime.command')} <span class="mp-required">*</span></label>
          <input type="text" ref="customCommand" placeholder="npx" />
        </sn-field>

        <sn-field process-inner-html="false">
          <label>${tPortal('marketplace.arguments')} <span class="mp-hint">${tPortal('marketplace.argumentsHint')}</span></label>
          <input type="text" ref="customArgs" placeholder="-y, @scope/mcp-server-name" />
        </sn-field>

        <sn-field process-inner-html="false">
          <label>${tPortal('marketplace.environment')} <span class="mp-hint">${tPortal('marketplace.environmentHint')}</span></label>
          <textarea ref="customEnv" rows="3" placeholder="API_KEY=sk-xxx&#10;DEBUG=true"></textarea>
        </sn-field>

        <sn-button variant="primary" ref="customInstallBtn">
          <span class="material-symbols-outlined" aria-hidden="true">add_circle</span>
          ${tPortal('text.installServer')}
        </sn-button>
        <div class="mp-form-status" role="status" ref="customStatus"></div>
      </div>
    </div>
  </div>
</div>

<div class="mp-mode-section" ref="contextSection" hidden>
  <p class="mp-context-intro">${tPortal('marketplace.contextDescription')}</p>
  <div class="mp-scrollable">
    <sn-empty-state process-inner-html="false" ${{ '@hidden': '!contextEmptyMessage' }}>
      <span ${{ textContent: 'contextEmptyMessage' }}></span>
    </sn-empty-state>
    <div class="mp-grid" ref="contextGrid" ${{ '@hidden': '!!contextEmptyMessage', itemize: 'contextItems', 'item-tag': 'mp-context-card' }}></div>
  </div>
</div>
`;
