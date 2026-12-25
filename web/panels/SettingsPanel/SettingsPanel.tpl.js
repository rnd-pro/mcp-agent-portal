import { html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/layout';
import 'symbiote-ui/ui/list';
import 'symbiote-ui/ui/navigation';
import { tPortal } from '../../common/localization.js';

// Categories in the list, the selected category (or the search results) in the detail. Refresh, Restart and Stop
// are panel menu actions (server-lifecycle.js); Save stores the voice, Telegram and Team Memory fields.
export default html`
<sn-list-detail-shell process-inner-html="false" class="stg-shell" has-detail ref="shell">
  <sn-field slot="list-header" process-inner-html="false" variant="compact" class="stg-search">
    <span class="material-symbols-outlined stg-search-icon" aria-hidden="true">search</span>
    <input type="search" spellcheck="false" ref="settingsSearch">
  </sn-field>
  <sn-nav-list slot="list" process-inner-html="false" ref="categoryNav">
    <div class="stg-nav-items" ${{ itemize: 'navItems', 'item-tag': 'pg-settings-nav-item' }}></div>
  </sn-nav-list>
  <sn-badge slot="detail-actions" variant="warning" ref="unsavedBadge" hidden>${tPortal('settingsNav.unsaved')}</sn-badge>
  <sn-button slot="detail-actions" variant="primary" ref="saveSettingsBtn" title="${tPortal('settingsNav.saveScope')}">${tPortal('text.save')}</sn-button>
  <div slot="detail" class="stg-detail" ref="sections">
    <div ref="restartStatus" class="stg-status"></div>
    <div ref="saveStatus" class="stg-status" role="status" hidden></div>
    <sn-banner process-inner-html="false" ref="loadNotice" hidden>
      <span ref="loadNoticeText"></span>
      <sn-button size="sm" ref="loadRetryBtn" hidden>${tPortal('text.retry')}</sn-button>
    </sn-banner>
    <div ref="providerAuthSummary" class="pm-auth-summary" ${{ '@hidden': '!hasProviderAuthSummary', itemize: 'providerAuthBanners', 'item-tag': 'pg-provider-auth-banner' }}></div>
    <section class="stg-section" data-category="general">
      <sn-section-header></sn-section-header>
      <sn-card process-inner-html="false">
        <span slot="title">Backend</span>
        <div ref="backendCard" ${{ '@aria-busy': 'backendBusy' }}>
          <sn-empty-state process-inner-html="false" class="pg-stg-pulse" ${{ '@hidden': '!backendLoading' }}>
            <span ${{ textContent: 'backendLoadingText' }}></span>
          </sn-empty-state>
          <sn-empty-state process-inner-html="false" class="stg-empty-error" ${{ '@hidden': '!backendError' }}>
            <span ${{ textContent: 'backendError' }}></span>
          </sn-empty-state>
          <div class="stg-metrics-list" ${{ itemize: 'backendMetrics', 'item-tag': 'pg-settings-metric', '@hidden': '!backendReady' }}></div>
        </div>
      </sn-card>
      <sn-card process-inner-html="false" ref="lifecycleCard">
        <span slot="title">Server Lifecycle</span>
        <sn-metric process-inner-html="false" ref="shutdownMetric"><span slot="label">Auto-shutdown</span><span slot="value" ref="shutdownTimer">—</span></sn-metric>
        <sn-metric process-inner-html="false"><span slot="label">Uptime</span><span slot="value" ref="uptimeVal">—</span></sn-metric>
      </sn-card>
      <sn-card process-inner-html="false" variant="flat" class="stg-instance-section">
        <span slot="title">Active Instances</span>
        <div ref="instanceList">
          <div class="stg-instance-items" ${{ itemize: 'instanceCards', 'item-tag': 'pg-settings-instance-card', '@hidden': '!hasInstances' }}></div>
          <sn-empty-state process-inner-html="false" ${{ '@hidden': '!instancesEmpty' }}>
            <span>${tPortal('text.noActiveInstances')}</span>
          </sn-empty-state>
        </div>
      </sn-card>
    </section>
    <section class="stg-section" data-category="appearance">
      <sn-section-header></sn-section-header>
      <sn-card process-inner-html="false" class="pg-theme-gallery-settings" ref="themeGalleryCard">
        <span slot="title">${tPortal('themeGallery.settingsTitle')}</span>
        <div class="pg-theme-gallery-settings-note">${tPortal('themeGallery.settingsHint')}</div>
        <div class="pg-theme-gallery-settings-row">
          <span class="pg-theme-gallery-settings-look">${tPortal('themeGallery.settingsLook')}: <span ref="themeGalleryLook"></span></span>
          <sn-button process-inner-html="false" data-theme-gallery-open ref="themeGalleryOpenBtn">${tPortal('themeGallery.settingsOpen')}</sn-button>
        </div>
      </sn-card>
      <sn-card process-inner-html="false" class="pg-language-settings" ref="languageCard">
        <span slot="title">Interface Language</span>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Language Mode</span>
          <select ref="localeModeInput">
            <option value="auto">${tPortal('settings.language.auto')}</option>
            <option value="en">${tPortal('settings.language.en')}</option>
            <option value="ru">${tPortal('settings.language.ru')}</option>
            <option value="es">${tPortal('settings.language.es')}</option>
          </select>
        </sn-field>
        <div class="pg-language-note" ref="languageNote">${tPortal('settingsNav.languageNote')}</div>
        <div class="pg-language-status" ref="languageStatus"></div>
      </sn-card>
    </section>
    <section class="stg-section" data-category="voice">
      <sn-section-header></sn-section-header>
      <sn-card process-inner-html="false" class="pg-voice-settings" ref="voiceCard">
        <span slot="title">Voice Input</span>
        <sn-section-header heading="${tPortal('settings.voice.sendGroup')}"></sn-section-header>
        <div class="pg-voice-grid">
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">English Command</span>
            <input type="text" ref="voiceSendCommandEnInput" placeholder="send">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Russian Command</span>
            <input type="text" ref="voiceSendCommandRuInput" placeholder="отправить">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Spanish Command</span>
            <input type="text" ref="voiceSendCommandEsInput" placeholder="enviar">
          </sn-field>
        </div>
        <sn-section-header heading="${tPortal('settings.voice.wakeGroup')}"></sn-section-header>
        <div class="pg-voice-grid">
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">English Start Command</span>
            <input type="text" ref="voiceWakeCommandEnInput" placeholder="Okay Agent">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Russian Start Command</span>
            <input type="text" ref="voiceWakeCommandRuInput" placeholder="О'кей Агент">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Spanish Start Command</span>
            <input type="text" ref="voiceWakeCommandEsInput" placeholder="Okey Agente">
          </sn-field>
        </div>
        <sn-section-header heading="${tPortal('settings.voice.cancelGroup')}"></sn-section-header>
        <div class="pg-voice-grid">
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">English Command</span>
            <input type="text" ref="voiceCancelCommandEnInput" placeholder="cancel, stop">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Russian Command</span>
            <input type="text" ref="voiceCancelCommandRuInput" placeholder="отмена, стоп">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Spanish Command</span>
            <input type="text" ref="voiceCancelCommandEsInput" placeholder="cancelar, detener">
          </sn-field>
        </div>
        <sn-section-header heading="${tPortal('settings.voice.deleteGroup')}"></sn-section-header>
        <div class="pg-voice-grid">
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">English Command</span>
            <input type="text" ref="voiceDeleteCommandEnInput" placeholder="delete, clear">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Russian Command</span>
            <input type="text" ref="voiceDeleteCommandRuInput" placeholder="удали, удалить, очистить">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Spanish Command</span>
            <input type="text" ref="voiceDeleteCommandEsInput" placeholder="borra, eliminar">
          </sn-field>
        </div>
        <sn-section-header heading="${tPortal('settings.voice.offGroup')}"></sn-section-header>
        <div class="pg-voice-grid">
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">English Command</span>
            <input type="text" ref="voiceOffCommandEnInput" placeholder="turn off">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Russian Command</span>
            <input type="text" ref="voiceOffCommandRuInput" placeholder="выключи">
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">Spanish Command</span>
            <input type="text" ref="voiceOffCommandEsInput" placeholder="apagar">
          </sn-field>
        </div>
        <div class="pg-voice-note">Separate alternative commands with commas.</div>
        <div class="pg-voice-note">${tPortal('settingsPanel.languageModeNote')}</div>
      </sn-card>
    </section>
    <section class="stg-section" data-category="projects">
      <sn-section-header></sn-section-header>
      <sn-card>
        <span slot="title">${tPortal('settingsPanel.projects')}</span>
        <pm-projects-root></pm-projects-root>
      </sn-card>
    </section>
    <section class="stg-section" data-category="integrations">
      <sn-section-header></sn-section-header>
      <sn-card process-inner-html="false" class="stg-integrations" ref="integrationsCard">
        <span slot="title">Integrations</span>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Telegram Token</span>
          <input type="password" ref="telegramTokenInput" placeholder="123456:ABC-DEF...">
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Authorized Chat ID</span>
          <input type="text" ref="telegramChatIdInput" placeholder="-100123456789">
        </sn-field>
      </sn-card>
      <sn-card process-inner-html="false" ref="modelsCard">
        <span slot="title">Provider Models</span>
        <div class="pm-actions">
          <span class="pm-status" ref="policyNote">${tPortal('settings.policyNote')}</span>
          <sn-button process-inner-html="false" ref="openPolicyBtn" ${{ onclick: 'onOpenPolicy' }}>
            <span class="material-symbols-outlined">tune</span>
            <span>${tPortal('settings.openPolicy')}</span>
          </sn-button>
        </div>
        <div
          class="pm-provider-tabs"
          ref="providerTabs"
          ${{ itemize: 'providerTabs', 'item-tag': 'pg-provider-tab-item' }}
        ></div>
        <div class="pm-auth-status" ref="providerAuthStatus">
          <div
            class="pm-auth-card"
            ${{ '@hidden': '!providerAuthVisible', '@data-status': 'providerAuthCardStatus' }}
          >
            <span class="material-symbols-outlined" ${{ textContent: 'providerAuthCardIcon' }}></span>
            <div class="pm-auth-copy">
              <strong ${{ textContent: 'providerAuthCardTitle' }}></strong>
              <span ${{ textContent: 'providerAuthCardDetail' }}></span>
            </div>
          </div>
        </div>
        <div class="pm-model-list" ref="modelList">
          <div class="pm-model-suggestions" ${{ '@hidden': '!hasModelSuggestions' }}>
            <span ${{ textContent: 'modelSuggestionsLabel' }}></span>
            <div
              class="stg-itemize-contents"
              ${{ itemize: 'modelSuggestions', 'item-tag': 'pg-model-suggestion-item' }}
            ></div>
          </div>
          <sn-empty-state process-inner-html="false" class="pm-model-empty" ${{ '@hidden': '!modelsEmpty' }}>
            <span>${tPortal('text.noCustomModels')}</span>
          </sn-empty-state>
          <div
            class="stg-itemize-contents"
            ${{ itemize: 'modelChips', 'item-tag': 'pg-model-chip-item', '@hidden': 'modelsEmpty' }}
          ></div>
        </div>
        <div class="pm-actions">
          <sn-button
            process-inner-html="false"
            ref="syncCliBtn"
            ${{ '@disabled': 'syncCliBusy', onclick: 'onSyncFromCli' }}
          >
            <span ${{ className: 'syncCliIconClass' }}>sync</span>
            <span ${{ textContent: 'syncCliLabel' }}></span>
          </sn-button>
          <sn-button variant="primary" ref="saveModelsBtn">Save Favorites</sn-button>
          <span class="pm-status" ref="modelStatus"></span>
        </div>

        <div class="pm-directory" ref="directoryEl" ${{ '@hidden': 'directoryHidden' }}>
          <sn-field process-inner-html="false" variant="compact" class="pm-search">
            <span class="material-symbols-outlined stg-search-icon">search</span>
            <input type="text" ref="searchInput" placeholder="Search models by name or ID...">
          </sn-field>
          <div class="pm-grid-header" ref="sortHeaders">
            <div></div>
            <div data-sort="name" ${{ className: 'sortNameClass', onclick: 'onSortClick' }}>Model <span class="s-icon" ${{ textContent: 'sortNameIcon' }}></span></div>
            <div data-sort="context_desc" ${{ className: 'sortContextClass', onclick: 'onSortClick' }}>Context <span class="s-icon" ${{ textContent: 'sortContextIcon' }}></span></div>
            <div data-sort="newest" ${{ className: 'sortNewestClass', onclick: 'onSortClick' }}>Date <span class="s-icon" ${{ textContent: 'sortNewestIcon' }}></span></div>
            <div data-sort="price_asc" ${{ className: 'sortPriceAscClass', onclick: 'onSortClick' }}>Prompt / 1M <span class="s-icon" ${{ textContent: 'sortPriceAscIcon' }}></span></div>
            <div data-sort="price_asc_out" ${{ className: 'sortPriceOutClass', onclick: 'onSortClick' }}>Output / 1M <span class="s-icon" ${{ textContent: 'sortPriceOutIcon' }}></span></div>
          </div>
          <div class="pm-grid-body" ref="directoryList">
            <sn-empty-state process-inner-html="false" ${{ '@hidden': '!directoryEmpty' }}>
              <span>${tPortal('text.noModelsDiscovered')}</span>
            </sn-empty-state>
            <div
              class="stg-directory-items"
              ${{ itemize: 'directoryRows', 'item-tag': 'pg-model-directory-row', '@hidden': 'directoryEmpty' }}
            ></div>
          </div>
        </div>
      </sn-card>
    </section>
    <section class="stg-section" data-category="googleWorkspace">
      <sn-section-header></sn-section-header>
      <pg-google-workspace-settings></pg-google-workspace-settings>
    </section>
    <section class="stg-section" data-category="teamMemory">
      <sn-section-header></sn-section-header>
      <sn-card process-inner-html="false" class="pg-library-settings" ref="agentPortalCard">
        <span slot="title">Agent Portal Libraries</span>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Team Memory Root</span>
          <input type="text" ref="teamMemoryRootInput" placeholder="/path/to/team-memory">
        </sn-field>
        <div class="pg-library-note">Absolute path to the shared team-memory directory holding agents, skills, contexts, and workflows. Leave empty when team memory is not configured.</div>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Open Library Path</span>
          <input type="text" ref="openLibraryPathInput" placeholder="/path/to/public-agent-portal-library">
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Team Library Repository</span>
          <input type="url" ref="teamLibraryRepoInput" placeholder="git@example.com:org/agent-portal-library.git">
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Team Library Branch</span>
          <input type="text" ref="teamLibraryBranchInput" placeholder="main">
        </sn-field>
        <div class="pg-library-note">Public items are installed into the private team library before project use. Secrets and runtime state stay outside .agent-portal.</div>
        <label class="pg-settings-toggle">
          <input type="checkbox" ref="proposalRecordingInput">
          <span>${tPortal('proposals.recordingSetting')}</span>
        </label>
        <label class="pg-settings-toggle">
          <input type="checkbox" ref="proposalRowsInput">
          <span>${tPortal('proposals.rowsSetting')}</span>
        </label>
        <div class="pg-library-note">${tPortal('proposals.rowsHint')}</div>
      </sn-card>
    </section>
    <section class="stg-section" data-category="security">
      <sn-section-header></sn-section-header>
      <sn-card process-inner-html="false" class="pg-network-settings" ref="networkCard">
        <span slot="title">Network Access</span>
        <label class="pg-settings-toggle">
          <input type="checkbox" ref="lanAccessInput">
          <span>Expose Agent Portal on the local network</span>
        </label>
        <div class="pg-network-status" ref="networkStatus">Restart is required after changing LAN access.</div>
        <div class="pg-network-links" ref="networkLinks" ${{ itemize: 'networkLinks' }}>
          <template>
            <a target="_blank" rel="noreferrer" ${{ '@href': 'url', textContent: 'label' }}></a>
          </template>
        </div>
        <div
          class="pg-network-approvals"
          ref="networkApprovals"
          ${{ itemize: 'networkApprovals', 'item-tag': 'pg-network-approval-item' }}
        ></div>
      </sn-card>
      <sn-card>
        <span slot="title">${tPortal('settingsPanel.providerKeys')}</span>
        <pm-provider-keys></pm-provider-keys>
      </sn-card>
    </section>
    <section class="stg-section" data-category="history">
      <sn-section-header></sn-section-header>
      <sn-card>
        <span slot="title">Settings History</span>
        <pm-config-history></pm-config-history>
      </sn-card>
    </section>
    <section class="stg-section" data-category="advanced">
      <sn-section-header></sn-section-header>
      <sn-card process-inner-html="false" class="stg-reset-section" ref="resetCard">
        <span slot="title">Reset / Clear Data</span>
        <div class="stg-reset-note">Clears all boards, cards, chats, goals, tasks and runtime state so the app looks freshly installed. Your settings are kept.</div>
        <label class="pg-settings-toggle">
          <input type="checkbox" ref="resetKeepSettingsInput" checked>
          <span>Keep my settings</span>
        </label>
        <div class="stg-actions">
          <sn-button variant="danger" ref="resetDataBtn"><span class="material-symbols-outlined">delete_sweep</span>Clear all data</sn-button>
        </div>
        <div ref="resetStatus" class="stg-status"></div>
      </sn-card>
    </section>
    <sn-empty-state process-inner-html="false" ref="searchEmpty" hidden>
      <span ref="searchEmptyText"></span>
    </sn-empty-state>
  </div>
</sn-list-detail-shell>
`;
