import { Symbiote } from '@symbiotejs/symbiote';
import { formatVoiceCommandList } from 'symbiote-ui/chat/voice-input-defaults.js';
import { normalizeVoiceCommandSettings } from 'symbiote-ui/chat/voice-settings.js';
import { sharedUiStyles as cssShared, uiConfirm } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import cssLocal from './SettingsPanel.css.js';
import template from './SettingsPanel.tpl.js';
import './SettingsItems.js';
import './ProviderKeys.js';
import './ProjectsRoot.js';
import './ConfigHistory.js';
import '../../components/GoogleWorkspaceSettings/GoogleWorkspaceSettings.js';
import {
  setPortalLocaleMode,
  tPortal,
} from '../../common/localization.js';
import { getLocalization } from 'symbiote-ui/locale';
import { offeredProviders } from '../../common/enabled-providers.js';
import { openResourcePolicy } from '../../common/open-resource-policy.js';
import { createPanelPolling } from '../../common/panel-polling.js';
import { getJson, postJson } from '../../common/http.js';
import { createLatest } from '../../common/request-scope.js';
import { frameOrTimeout } from '../../common/frame.js';
import { createSettingsLoadState, saveFromControl } from './settings-load.js';
import { ServerLifecycle, setStatus } from './server-lifecycle.js';
import { SettingsNav } from './settings-nav.js';
import { bindThemeLookName } from './settings-theme-look.js';

const MODEL_PROVIDERS = ['opencode', 'antigravity', 'claude', 'codex'];

const SORT_COLUMNS = [
  ['name', 'sortNameClass', 'sortNameIcon'],
  ['context_desc', 'sortContextClass', 'sortContextIcon'],
  ['newest', 'sortNewestClass', 'sortNewestIcon'],
  ['price_asc', 'sortPriceAscClass', 'sortPriceAscIcon'],
  ['price_asc_out', 'sortPriceOutClass', 'sortPriceOutIcon'],
];

const AUTH_STATUS_ICONS = {
  success: 'verified',
  warning: 'warning',
  error: 'error',
  muted: 'info',
};

/** @param {string} operation */
function settingsScope(operation) {
  return {
    project: 'global',
    tab: 'settings',
    panel: 'settings',
    operation,
  };
}

/**
 * @param {string} sortCol
 * @param {number} sortDir
 */
function buildSortState(sortCol, sortDir) {
  let state = {};
  let glyph = sortDir === 1 ? '↓' : '↑';
  for (let [col, classKey, iconKey] of SORT_COLUMNS) {
    let active = sortCol === col;
    state[classKey] = active ? 'sortable active' : 'sortable';
    state[iconKey] = active ? glyph : '';
  }
  return state;
}

/**
 * @param {any} auth
 */
function buildOpenCodeAuthView(auth) {
  let title = auth.installed
    ? `OpenCode ${auth.version || ''}`.trim()
    : tPortal('settingsPanel.notInstalled', { provider: 'OpenCode' });
  let details = [];
  let poolModels = auth.modelPool?.models || [];
  let status = 'warning';
  if (!auth.installed) {
    status = 'error';
  } else if (auth.deepseekConfigured || poolModels.length) {
    status = 'success';
    details.push(auth.deepseekConfigured ? 'DeepSeek connected' : 'DeepSeek not connected');
  } else {
    details.push('DeepSeek not connected');
  }
  if (poolModels.length) {
    let toolModels = poolModels.filter((model) => model.toolCall).length;
    details.push(`Model pool connected: ${poolModels.length} models, ${toolModels} with tool calling`);
  }
  if (auth.environmentProviders?.length) details.push(`Env: ${auth.environmentProviders.join(', ')}`);
  if (auth.credentialProviders?.length) details.push(`Credentials: ${auth.credentialProviders.join(', ')}`);
  if (auth.credentialStoreUnreadable) details.push('Credential store unreadable');
  return { status, title, details };
}

/**
 * @param {any} auth
 */
function buildClaudeAuthView(auth) {
  let title = auth.installed
    ? `Claude Code ${auth.version || ''}`.trim()
    : tPortal('settingsPanel.notInstalled', { provider: 'Claude Code' });
  let details = [];
  let status = 'warning';
  if (!auth.installed) {
    status = 'error';
  } else if (auth.authenticated) {
    status = 'success';
    if (auth.authSource === 'oauth-env') {
      details.push('OAuth env present');
    } else if (auth.loggedIn === true) {
      let methodSuffix = auth.authMethod && auth.authMethod !== 'none' ? ` via ${auth.authMethod}` : '';
      details.push(`Logged in${methodSuffix}`);
    } else {
      details.push('Local auth detected');
    }
  } else {
    details.push(auth.loggedIn === false ? 'Claude Code not logged in' : 'Native auth not verified');
    details.push('Run claude auth login');
  }
  if (auth.localCredentialsPresent && auth.loggedIn !== true) {
    details.push(
      auth.loggedIn === false
        ? 'Local credentials not accepted by current CLI'
        : 'Local credentials present but not verified',
    );
  }
  if (auth.ignoredProxyEnvPresent) details.push('Anthropic proxy/API env ignored');
  return { status, title, details };
}

/**
 * @param {string} provider
 * @param {any} auth
 */
function buildProviderAuthView(provider, auth) {
  if (auth.installed === null) {
    return {
      status: 'muted',
      title: tPortal('settingsPanel.cliNotChecked'),
      details: [],
    };
  }
  if (provider === 'opencode') return buildOpenCodeAuthView(auth);
  if (provider === 'claude') return buildClaudeAuthView(auth);
  return {
    status: 'muted',
    title: `${provider} auth`,
    details: ['Status not probed'],
  };
}

/**
 * @param {string} provider
 * @param {Record<string, any[]>} defaultModels
 * @param {any[]} codexModels
 * @param {any[]} antigravityModels
 */
function buildModelSuggestions(provider, defaultModels, codexModels, antigravityModels) {
  if (provider === 'antigravity') {
    let models = antigravityModels.length ? antigravityModels : (defaultModels.antigravity || []);
    let items = [];
    for (let entry of models) {
      let id = typeof entry === 'string' ? entry : entry?.id;
      if (!id) continue;
      items.push({ modelId: id, label: entry.displayName || entry.name || id, tooltip: id });
    }
    return { label: 'Antigravity CLI models', items };
  }
  if (provider === 'claude') {
    let claudeModels = defaultModels.claude || [];
    let items = [];
    for (let entry of claudeModels) {
      let id = typeof entry === 'string' ? entry : entry?.id;
      if (!id) continue;
      items.push({
        modelId: id,
        label: typeof entry === 'string' ? entry : (entry.name || id),
        tooltip: entry?.description ? `${id} · ${entry.description}` : '',
      });
    }
    return {
      label: tPortal('text.claudeCodeModels'),
      items,
    };
  }
  if (provider === 'codex' && codexModels.length > 0) {
    let items = codexModels.map((entry) => {
      let efforts = entry.supportedReasoningEfforts?.map((option) => option.reasoningEffort).join(', ');
      let tiers = entry.serviceTiers?.map((tier) => tier.name || tier.id).join(', ');
      let tooltip = [entry.id, efforts ? `reasoning: ${efforts}` : '', tiers ? `tiers: ${tiers}` : '']
        .filter(Boolean)
        .join(' · ');
      return {
        modelId: entry.id,
        label: entry.displayName || entry.id,
        tooltip,
      };
    });
    return {
      label: 'Codex CLI models',
      items,
    };
  }
  return {
    label: '',
    items: [],
  };
}

/**
 * @param {any} a
 * @param {any} b
 * @param {string} sortCol
 */
function compareDirectoryColumn(a, b, sortCol) {
  if (sortCol === 'price_asc') return (a.rawPrompt ?? 999999) - (b.rawPrompt ?? 999999);
  if (sortCol === 'price_asc_out') return (a.rawCompletion ?? 999999) - (b.rawCompletion ?? 999999);
  if (sortCol === 'context_desc') return (b.context ?? -1) - (a.context ?? -1);
  if (sortCol === 'newest') return (b.created ?? 0) - (a.created ?? 0);
  return (a.name || a.id).localeCompare(b.name || b.id);
}

/**
 * @param {any[]} cliModels
 * @param {string[]} favs
 * @param {string} filterQuery
 * @param {string} sortCol
 * @param {number} sortDir
 */
function filterAndSortDirectory(cliModels, favs, filterQuery, sortCol, sortDir) {
  let items = filterQuery
    ? cliModels.filter((m) => {
      let name = (m.name || '').toLowerCase();
      let id = (m.id || '').toLowerCase();
      return name.includes(filterQuery) || id.includes(filterQuery);
    })
    : [...cliModels];

  items.sort((a, b) => {
    let aFav = favs.includes(a.id);
    let bFav = favs.includes(b.id);
    if (aFav !== bFav) return aFav ? -1 : 1;

    let diff = compareDirectoryColumn(a, b, sortCol);
    if (diff !== 0) return diff * sortDir;

    if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
    return (a.name || a.id).localeCompare(b.name || b.id);
  });
  return items;
}

/**
 * @param {any} m
 * @param {boolean} isFav
 */
function buildDirectoryRow(m, isFav) {
  let ctx = m.context ? `${Math.round(m.context / 1000)}k` : '—';
  let pricePrompt = m.pricePrompt ? `$${m.pricePrompt}` : '—';
  let priceCompletion = m.isFree ? '' : (m.priceCompletion ? `$${m.priceCompletion}` : '—');
  let dateStr = '—';
  if (m.created && m.created > 0) {
    let date = new Date(m.created * 1000);
    dateStr = date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  }
  let hasVision = Boolean(m.isVision);
  let hasTools = Boolean(m.isTools);
  let hasMaxOutput = Boolean(m.maxOutput);
  return {
    modelId: m.id,
    name: m.name || m.id,
    starClass: isFav ? 'pm-col-star active' : 'pm-col-star',
    starGlyph: isFav ? '★' : '☆',
    hasTags: hasVision || hasTools || hasMaxOutput,
    hasVision,
    hasTools,
    hasMaxOutput,
    maxOutputLabel: hasMaxOutput ? `${Math.round(m.maxOutput / 1000)}k Out` : '',
    ctx,
    dateStr,
    isFree: Boolean(m.isFree),
    pricePrompt,
    priceCompletion,
  };
}

/**
 * @param {any} networkAccess
 * @param {boolean} requested
 * @param {boolean} active
 */
function buildNetworkLinks(networkAccess, requested, active) {
  let links = [];
  if (networkAccess.localUrl) {
    links.push({
      url: networkAccess.localUrl,
      label: tPortal('text.currentLocalUrl', { url: networkAccess.localUrl }),
    });
  }
  for (let url of networkAccess.lanUrls || []) {
    links.push({
      url,
      label: tPortal('text.currentLanUrl', { url }),
    });
  }
  if (requested && !active) {
    for (let url of networkAccess.availableLanUrls || []) {
      links.push({
        url,
        label: tPortal('text.afterRestartUrl', { url }),
      });
    }
  }
  return links;
}

/** @param {any} inst */
function buildInstanceCard(inst) {
  let uptime = inst.startedAt
    ? tPortal('settingsNav.minutes', { count: Math.round((Date.now() - inst.startedAt) / 60000) })
    : '—';
  return {
    name: inst.name || tPortal('settingsNav.unknownName'),
    path: String(inst.project || inst.projectPath || '—'),
    pid: String(inst.pid ?? '—'),
    port: String(inst.port ?? '—'),
    uptime,
  };
}

export class SettingsPanel extends Symbiote {
  init$ = {
    navItems: [],
    backendBusy: 'false',
    backendLoading: false,
    backendLoadingText: tPortal('text.loading'),
    backendError: '',
    backendReady: false,
    backendMetrics: [],
    instanceCards: [],
    hasInstances: false,
    instancesEmpty: false,
    networkLinks: [],
    networkApprovals: [],
    hasProviderAuthSummary: false,
    providerAuthBanners: [],
    providerTabs: [],
    providerAuthVisible: false,
    providerAuthCardStatus: 'muted',
    providerAuthCardIcon: 'info',
    providerAuthCardTitle: '',
    providerAuthCardDetail: '',
    hasModelSuggestions: false,
    modelSuggestionsLabel: '',
    modelSuggestions: [],
    modelsEmpty: true,
    modelChips: [],
    syncCliBusy: false,
    syncCliIconClass: 'material-symbols-outlined',
    syncCliLabel: tPortal('text.discoverUpdate'),
    directoryHidden: false,
    directoryEmpty: false,
    directoryRows: [],
    ...buildSortState('name', 1),
  };

  _providerAuthRefreshInFlight = null;
  _claudeLoginStarting = false;
  _teardown = new AbortController();
  // Saves and the backend info load are single-flight: a second press while one is on its way joins it.
  _saves = createLatest();
  // Status, approvals and provider sign-in refresh while the panel is shown; a hidden or moved panel pauses them.
  _polling = createPanelPolling([
    {
      everyMs: 5000,
      run: () => this._server?.fetchStatus(),
    },
    {
      everyMs: 3000,
      run: () => this._fetchNetworkApprovals(),
    },
    {
      everyMs: 5000,
      run: () => this._refreshProviderAuth({ notify: true }),
    },
  ]);
  _onProviderAuthVisibilityChange = () => {
    if (!globalThis.document?.hidden) this._refreshProviderAuth({ notify: true });
  };
  _settings = {};

  renderCallback() {
    this._initProviderModels();
    this._bindItemEvents();
    this._server = new ServerLifecycle({
      status: this.ref.restartStatus,
      uptime: this.ref.uptimeVal,
      shutdown: this.ref.shutdownTimer,
      shutdownMetric: this.ref.shutdownMetric,
      refresh: () => this.fetchInfo(),
    });
    this._nav = new SettingsNav({
      shell: this.ref.shell,
      nav: this.ref.categoryNav,
      search: this.ref.settingsSearch,
      body: this.ref.sections,
      empty: this.ref.searchEmpty,
      emptyText: this.ref.searchEmptyText,
      saveControls: [this.ref.saveSettingsBtn],
      savedCards: [this.ref.voiceCard, this.ref.integrationsCard, this.ref.agentPortalCard],
      unsaved: this.ref.unsavedBadge,
      onNavItems: (items) => {
        this.$ = { navItems: items };
      },
    });
    this._nav.init();
    this.addEventListener(
      'panel-menu-action',
      /** @param {CustomEvent} event */ (event) => this._server.runMenuAction(event.detail?.actionId),
    );
    // The layout node takes menu actions once it is set up around the panel, a frame after the panel's own init.
    frameOrTimeout(() => this.dispatchEvent(new CustomEvent('panel-menu-actions', {
      bubbles: true,
      composed: true,
      detail: {
        actions: this._server.menuActions(),
      },
    })));
    this.ref.saveSettingsBtn.onclick = () => this.saveSettings();
    this.ref.resetDataBtn.onclick = () => this.resetData();
    this.ref.lanAccessInput.onchange = () => this.saveNetworkAccessSettings();
    this.ref.localeModeInput.onchange = () => this.saveLocalizationSettings();
    this._stopThemeLook = bindThemeLookName(this.ref.themeGalleryLook);
    this._settingsLoad = createSettingsLoadState({
      controls: () => this._settingsControls(),
      cards: () => [
        this.ref.languageCard,
        this.ref.voiceCard,
        this.ref.networkCard,
        this.ref.integrationsCard,
        this.ref.agentPortalCard,
      ],
      notice: this.ref.loadNotice,
      noticeText: this.ref.loadNoticeText,
      retry: this.ref.loadRetryBtn,
    });
    this.ref.loadRetryBtn.onclick = () => this.fetchSettings();
    this._renderLocaleModeOptions();
    this.fetchInfo();
    this.fetchSettings();
    this._server.fetchStatus();
    this._fetchNetworkApprovals();
    globalThis.document?.addEventListener?.(
      'visibilitychange',
      this._onProviderAuthVisibilityChange,
      { signal: this._teardown.signal },
    );
  }

  _bindItemEvents() {
    this.addEventListener('network-approval-action', /** @param {CustomEvent} event */ (event) => {
      if (!event.detail?.id) return;
      this._resolveNetworkApproval(event.detail.id, Boolean(event.detail.approve));
    });
    this.addEventListener('provider-auth-action', /** @param {CustomEvent} event */ (event) => {
      if (event.detail?.actionKey === 'claude-login') this._startClaudeLogin();
    });
    this.addEventListener('provider-tab-select', /** @param {CustomEvent} event */ (event) => {
      let provider = event.detail?.provider;
      if (!provider) return;
      this._activeProvider = provider;
      this.ref.searchInput.value = '';
      this._filterQuery = '';
      this._renderProviderTabs();
    });
    this.addEventListener('model-suggest-add', /** @param {CustomEvent} event */ (event) => {
      let modelId = event.detail?.modelId;
      if (!modelId) return;
      if (!this._userModels[this._activeProvider]) this._userModels[this._activeProvider] = [];
      if (!this._userModels[this._activeProvider].includes(modelId)) {
        this._userModels[this._activeProvider].push(modelId);
      }
      this._renderModelList();
    });
    this.addEventListener('model-chip-remove', /** @param {CustomEvent} event */ (event) => {
      let modelId = event.detail?.modelId;
      if (!modelId) return;
      let models = this._userModels[this._activeProvider] || [];
      this._userModels[this._activeProvider] = models.filter((item) => item !== modelId);
      this._renderModelList();
      if (this._activeProvider === 'opencode') this._renderDirectory();
    });
    this.addEventListener('model-star-toggle', /** @param {CustomEvent} event */ (event) => {
      let id = event.detail?.modelId;
      if (!id) return;
      if (!this._userModels.opencode) this._userModels.opencode = [];
      let arr = this._userModels.opencode;
      if (arr.includes(id)) {
        this._userModels.opencode = arr.filter((item) => item !== id);
      } else {
        arr.push(id);
      }
      this._renderModelList();
      this._renderDirectory();
    });
  }

  onOpenPolicy() {
    openResourcePolicy();
  }

  onSyncFromCli() {
    this._syncFromCli();
  }

  /** @param {Event} event */
  onSortClick(event) {
    let target = /** @type {HTMLElement | null} */ (event.currentTarget);
    let col = target?.dataset?.sort;
    if (!col) return;
    if (this._sortCol === col) {
      this._sortDir *= -1;
    } else {
      this._sortCol = col;
      this._sortDir = col === 'name' || col === 'price_asc' ? 1 : -1;
    }
    this._renderDirectory();
  }

  connectedCallback() {
    super.connectedCallback();
    this._polling.connect();
  }

  async fetchSettings() {
    this._settingsLoad.begin();
    try {
      let r = await getJson('/api/settings');
      if (r.telegramToken) {
        this.ref.telegramTokenInput.value = r.telegramToken;
      }
      if (r.telegramChatId) {
        this.ref.telegramChatIdInput.value = r.telegramChatId;
      }
      this._settings = r || {};
      this._applyLocalizationSettings(r.localization || {});
      this._applyVoiceInputSettings(r.voiceInput || {});
      this._applyAgentPortalSettings(r.agentPortal || {});
      if (this._lastNetworkAccess) this._renderNetworkAccess(this._lastNetworkAccess);
      this._settingsLoad.succeed();
      this._nav?.setDirty(false);
    } catch (e) {
      this._settingsLoad.fail(e);
    }
  }

  /** Controls whose values come from the stored settings. */
  _settingsControls() {
    return [
      this.ref.localeModeInput,
      ...this.ref.voiceCard.querySelectorAll('input'),
      this.ref.lanAccessInput,
      this.ref.telegramTokenInput,
      this.ref.telegramChatIdInput,
      this.ref.saveSettingsBtn,
      ...this.ref.agentPortalCard.querySelectorAll('input'),
    ];
  }

  // "Saved" appears only after the server confirmed the save; a failure shows the server's text.
  saveSettings() {
    return this._saves.run(settingsScope('save'), async () => {
      let btn = this.ref.saveSettingsBtn;
      let status = this.ref.saveStatus;
      btn.loading = true;
      setStatus(status, '');
      status.hidden = true;
      try {
        let telegramToken = this.ref.telegramTokenInput.value.trim();
        let telegramChatId = this.ref.telegramChatIdInput.value.trim();
        let agentPortal = this._readAgentPortalSettings();
        let localization = this._readLocalizationSettings();
        let voiceInput = this._readVoiceInputSettings();
        await postJson('/api/settings', { telegramToken, telegramChatId, localization, voiceInput, agentPortal });
        this._settings = { ...this._settings, telegramToken, telegramChatId, localization, voiceInput, agentPortal };
        this._nav?.setDirty(false);
        btn.textContent = tPortal('text.savedRestart');
        setTimeout(() => {
          btn.textContent = tPortal('text.save');
        }, 4000);
      } catch (e) {
        btn.textContent = tPortal('text.save');
        setStatus(status, tPortal('settings.saveFailed', { message: e.message }), 'error');
        status.hidden = false;
      } finally {
        btn.loading = false;
      }
    });
  }

  async resetData() {
    let keepSettings = this.ref.resetKeepSettingsInput?.checked !== false;
    let confirmKey = keepSettings ? 'settings.reset.confirmKeep' : 'settings.reset.confirmAll';
    if (!(await uiConfirm(tPortal(confirmKey)))) return;
    let btn = this.ref.resetDataBtn;
    btn.disabled = true;
    setStatus(this.ref.resetStatus, tPortal('settings.reset.inProgress'), 'warning');
    try {
      let res = await fetch('/api/state/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepSettings }),
      });
      let body = await res.json().catch(() => ({}));
      if (!res.ok || body.error) throw new Error(body.error || `HTTP ${res.status}`);
      setStatus(this.ref.resetStatus, tPortal('settings.reset.done'), 'success');
      setTimeout(() => globalThis.location?.reload?.(), 600);
    } catch (e) {
      setStatus(this.ref.resetStatus, tPortal('settings.reset.failed', { message: e.message }), 'error');
      btn.disabled = false;
    }
  }

  async saveLocalizationSettings() {
    let localization = this._readLocalizationSettings();
    let storedMode = this._settings.localization?.mode || getLocalization().mode;
    try {
      await saveFromControl(
        this.ref.localeModeInput,
        () => this._saves.run(settingsScope('localization'), () => postJson('/api/settings', { localization })),
        () => { this.ref.localeModeInput.value = storedMode; },
      );
      this._settings = { ...this._settings, localization };
      setPortalLocaleMode(localization.mode);
      setStatus(this.ref.languageStatus, tPortal('settings.language.saved'), 'success');
      setTimeout(() => globalThis.location?.reload?.(), 250);
    } catch (e) {
      setStatus(
        this.ref.languageStatus,
        tPortal('settings.language.saveFailed', { message: e.message }),
        'error',
      );
    }
  }

  _renderLocaleModeOptions(selected = getLocalization().mode) {
    let select = this.ref.localeModeInput;
    if (!select) return;
    let options = [...(select.querySelectorAll?.('option') || select.options || [])];
    if (options.length > 0) {
      let match = null;
      for (let option of options) {
        if (option.value === selected) {
          match = option;
        } else {
          option.selected = false;
          option.removeAttribute('selected');
        }
      }
      if (match) {
        match.selected = true;
        match.setAttribute('selected', '');
      }
      return;
    }
    select.value = selected;
  }

  _applyLocalizationSettings(raw) {
    let mode = raw.mode || getLocalization().mode;
    this._renderLocaleModeOptions(mode);
  }

  _readLocalizationSettings() {
    return {
      mode: this.ref.localeModeInput.value || 'auto',
    };
  }

  _applyVoiceInputSettings(raw) {
    let settings = normalizeVoiceCommandSettings(raw);
    this.ref.voiceSendCommandEnInput.value = settings.sendCommands.en;
    this.ref.voiceSendCommandRuInput.value = settings.sendCommands.ru;
    this.ref.voiceSendCommandEsInput.value = settings.sendCommands.es;
    this.ref.voiceWakeCommandEnInput.value = settings.wakeCommands.en;
    this.ref.voiceWakeCommandRuInput.value = settings.wakeCommands.ru;
    this.ref.voiceWakeCommandEsInput.value = settings.wakeCommands.es;
    this.ref.voiceCancelCommandEnInput.value = formatVoiceCommandList(settings.actionCommands.cancel.en);
    this.ref.voiceCancelCommandRuInput.value = formatVoiceCommandList(settings.actionCommands.cancel.ru);
    this.ref.voiceCancelCommandEsInput.value = formatVoiceCommandList(settings.actionCommands.cancel.es);
    this.ref.voiceDeleteCommandEnInput.value = formatVoiceCommandList(settings.actionCommands.delete.en);
    this.ref.voiceDeleteCommandRuInput.value = formatVoiceCommandList(settings.actionCommands.delete.ru);
    this.ref.voiceDeleteCommandEsInput.value = formatVoiceCommandList(settings.actionCommands.delete.es);
    this.ref.voiceOffCommandEnInput.value = formatVoiceCommandList(settings.actionCommands.off.en);
    this.ref.voiceOffCommandRuInput.value = formatVoiceCommandList(settings.actionCommands.off.ru);
    this.ref.voiceOffCommandEsInput.value = formatVoiceCommandList(settings.actionCommands.off.es);
  }

  _readVoiceInputSettings() {
    let current = this._settings?.voiceInput || {};
    return {
      sendByCommandEnabled: Boolean(current.sendByCommandEnabled),
      voiceResponseEnabled: Boolean(current.voiceResponseEnabled),
      languageMode: ['auto', 'ru', 'es', 'en'].includes(current.languageMode) ? current.languageMode : 'auto',
      ...normalizeVoiceCommandSettings({
        sendCommands: {
          en: this.ref.voiceSendCommandEnInput.value,
          ru: this.ref.voiceSendCommandRuInput.value,
          es: this.ref.voiceSendCommandEsInput.value,
        },
        wakeCommands: {
          en: this.ref.voiceWakeCommandEnInput.value,
          ru: this.ref.voiceWakeCommandRuInput.value,
          es: this.ref.voiceWakeCommandEsInput.value,
        },
        actionCommands: {
          cancel: {
            en: this.ref.voiceCancelCommandEnInput.value,
            ru: this.ref.voiceCancelCommandRuInput.value,
            es: this.ref.voiceCancelCommandEsInput.value,
          },
          delete: {
            en: this.ref.voiceDeleteCommandEnInput.value,
            ru: this.ref.voiceDeleteCommandRuInput.value,
            es: this.ref.voiceDeleteCommandEsInput.value,
          },
          off: {
            en: this.ref.voiceOffCommandEnInput.value,
            ru: this.ref.voiceOffCommandRuInput.value,
            es: this.ref.voiceOffCommandEsInput.value,
          },
        },
      }),
    };
  }

  async saveNetworkAccessSettings() {
    let storedLan = this._settings.agentPortal?.networkAccess?.lanEnabled === true;
    try {
      let agentPortal = this._readAgentPortalSettings();
      await saveFromControl(
        this.ref.lanAccessInput,
        () => this._saves.run(settingsScope('network'), () => postJson('/api/settings', { agentPortal })),
        () => { this.ref.lanAccessInput.checked = storedLan; },
      );
      this._settings = { ...this._settings, agentPortal };
      this._renderNetworkAccess(this._lastNetworkAccess || null);
      setStatus(this.ref.restartStatus, tPortal('text.networkSettingSaved'), 'warning');
    } catch (e) {
      setStatus(this.ref.restartStatus, tPortal('settings.network.saveFailed', { message: e.message }), 'error');
    }
  }

  _applyAgentPortalSettings(raw) {
    this.ref.teamMemoryRootInput.value = raw.teamMemoryRoot || '';
    this.ref.openLibraryPathInput.value = raw.openLibraryPath || '';
    this.ref.teamLibraryRepoInput.value = raw.teamLibraryRepo || '';
    this.ref.teamLibraryBranchInput.value = raw.teamLibraryBranch || 'main';
    this.ref.lanAccessInput.checked = raw.networkAccess?.lanEnabled === true;
    this.ref.proposalRecordingInput.checked = raw.improvementProposals?.recording === true;
    this.ref.proposalRowsInput.checked = raw.improvementProposals?.trackerRows?.enabled === true;
  }

  _readAgentPortalSettings() {
    let current = this._settings.agentPortal || {};
    return {
      ...current,
      teamMemoryRoot: this.ref.teamMemoryRootInput.value.trim(),
      openLibraryPath: this.ref.openLibraryPathInput.value.trim(),
      teamLibraryRepo: this.ref.teamLibraryRepoInput.value.trim(),
      teamLibraryBranch: this.ref.teamLibraryBranchInput.value.trim() || 'main',
      networkAccess: {
        ...(current.networkAccess || {}),
        lanEnabled: this.ref.lanAccessInput.checked,
      },
      improvementProposals: {
        ...(current.improvementProposals || {}),
        recording: this.ref.proposalRecordingInput.checked,
        trackerRows: {
          ...(current.improvementProposals?.trackerRows || {}),
          enabled: this.ref.proposalRowsInput.checked,
        },
      },
    };
  }

  disconnectedCallback() {
    this._polling.disconnect();
    super.disconnectedCallback();
  }

  destroyCallback() {
    this._teardown.abort();
    this._stopThemeLook?.();
    this._settingsLoad?.dispose();
  }

  suspendLayout() {
    this._polling.suspend();
  }

  resumeLayout() {
    this._polling.resume();
  }

  _applyProviderAuth(providerAuth, { render = true, notify = true } = {}) {
    let previousClaude = this._providerAuth?.providers?.claude;
    this._providerAuth = providerAuth || { providers: {} };
    let currentClaude = this._providerAuth?.providers?.claude;
    if (render) {
      this._renderProviderAuthSummary();
      this._renderProviderAuth();
    }
    if (notify && previousClaude?.authenticated === false && currentClaude?.authenticated === true) {
      let message = tPortal('text.claudeCodeLoginComplete');
      setStatus(this.ref.restartStatus, message, 'success');
      setTimeout(() => {
        if (this.ref.restartStatus.textContent === message) {
          setStatus(this.ref.restartStatus, '', 'muted');
        }
      }, 5000);
    }
  }

  async _refreshProviderAuth({ notify = true, quiet = true } = {}) {
    if (this._providerAuthRefreshInFlight) return this._providerAuthRefreshInFlight;
    this._providerAuthRefreshInFlight = (async () => {
      let res = await fetch('/api/settings/provider-auth');
      let body = await res.json().catch(() => ({}));
      if (!res.ok || body.error) {
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      this._applyProviderAuth(body.providerAuth || { providers: {} }, { notify });
      return body.providerAuth;
    })();
    try {
      return await this._providerAuthRefreshInFlight;
    } catch (e) {
      if (!quiet) {
        setStatus(
          this.ref.restartStatus,
          tPortal('text.claudeCodeAuthRefreshFailed', { message: e.message }),
          'error',
        );
      }
      return null;
    } finally {
      this._providerAuthRefreshInFlight = null;
    }
  }

  async _fetchNetworkApprovals() {
    try {
      let r = await fetch('/api/network-auth/pending').then((res) => res.json());
      this._renderNetworkApprovals(r.pending || []);
    } catch {
      this._renderNetworkApprovals([]);
    }
  }

  _renderNetworkApprovals(pending) {
    let items = Array.isArray(pending)
      ? pending.map((request) => ({
        requestId: request.id,
        title: tPortal('text.approveBrowser', { id: request.id }),
        address: request.address || tPortal('text.unknownAddress'),
        userAgent: request.userAgent || tPortal('text.unknownBrowser'),
      }))
      : [];
    this.$ = { networkApprovals: items };
  }

  async _resolveNetworkApproval(id, approve) {
    let route = approve ? '/api/network-auth/approve' : '/api/network-auth/reject';
    await fetch(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    await this._fetchNetworkApprovals();
  }

  fetchInfo() {
    return this._saves.run(settingsScope('info'), () => this._loadInfo());
  }

  // A refresh keeps the shown backend facts until the new ones arrive; only the first load shows Loading.
  async _loadInfo() {
    if (!this._infoShown) {
      this.$ = {
        backendBusy: 'true',
        backendLoading: true,
        backendError: '',
        backendReady: false,
      };
    } else {
      this.$ = { backendBusy: 'true' };
    }
    try {
      let [info, instances, modelsInfo] = await Promise.all([
        fetch('/api/project-info').then((res) => res.json()),
        fetch('/api/instances').then((res) => res.json()),
        fetch('/api/settings/models').then((res) => res.json()).catch(() => ({ userModels: {}, cliModels: [] })),
      ]);

      this._userModels = modelsInfo.userModels || {};
      this._cliModels = modelsInfo.cliModels || [];
      this._codexModels = modelsInfo.codexModels || [];
      this._codexDiscovery = modelsInfo.codexDiscovery || null;
      this._antigravityModels = modelsInfo.antigravityModels || [];
      this._antigravityDiscovery = modelsInfo.antigravityDiscovery || null;
      this._defaultModels = modelsInfo.defaultModels || {};
      this._providers = offeredProviders(MODEL_PROVIDERS, modelsInfo.providers);
      this._applyProviderAuth(modelsInfo.providerAuth || { providers: {} }, { render: false, notify: true });
      this._renderProviderTabs();
      if (this._codexDiscovery?.error && this._providers.includes('codex')) {
        this._setModelStatus(tPortal('settingsNav.codexDiscovery', { error: this._codexDiscovery.error }), 'error');
      }

      let hasInstances = Array.isArray(instances) && instances.length > 0;
      this.$ = {
        backendLoading: false,
        backendError: '',
        backendReady: true,
        backendMetrics: [
          { label: tPortal('text.status'), value: tPortal('text.running'), status: 'success' },
          { label: tPortal('text.project'), value: String(info.name || '—'), status: '' },
          { label: tPortal('text.path'), value: String(info.path || '—'), status: '' },
          { label: 'PID', value: String(info.pid || '—'), status: '' },
          { label: tPortal('text.connectedAgents'), value: String(info.agents ?? '—'), status: '' },
        ],
        instanceCards: hasInstances ? instances.map(buildInstanceCard) : [],
        hasInstances,
        instancesEmpty: !hasInstances,
      };
      this._infoShown = true;
      this._renderNetworkAccess(info.networkAccess || null);
    } catch (t) {
      console.error('[SettingsPanel] fetch error:', t);
      this._infoShown = false;
      this.$ = {
        backendLoading: false,
        backendReady: false,
        backendError: tPortal('text.errorWithMessage', { message: t.message }),
      };
    } finally {
      this.$ = { backendBusy: 'false' };
    }
  }

  _renderNetworkAccess(networkAccess) {
    this._lastNetworkAccess = networkAccess;
    if (!networkAccess) {
      setStatus(this.ref.networkStatus, tPortal('text.networkUnavailable'), 'warning');
      this.$ = { networkLinks: [] };
      return;
    }
    let active = networkAccess.lanEnabled === true;
    let requested = this.ref.lanAccessInput.checked === true;
    let pending = requested !== active;
    setStatus(
      this.ref.networkStatus,
      pending
        ? tPortal('text.networkPendingRestart', { target: requested ? 'LAN' : tPortal('text.loopbackOnly') })
        : active
          ? tPortal('text.networkLanEnabled', { host: networkAccess.bindHost || '—' })
          : tPortal('text.networkLanDisabled', { host: networkAccess.bindHost || '127.0.0.1' }),
      pending ? 'warning' : active ? 'success' : 'muted',
    );
    this.$ = { networkLinks: buildNetworkLinks(networkAccess, requested, active) };
  }

  // ── Provider Models ──

  _activeProvider = 'opencode';
  _userModels = {};
  _cliModels = [];
  _codexModels = [];
  _codexDiscovery = null;
  _antigravityModels = [];
  _antigravityDiscovery = null;
  /** @type {Record<string, any[]>} */
  _defaultModels = {};
  _providerAuth = { providers: {} };

  _initProviderModels() {
    this.ref.saveModelsBtn.onclick = () => this._saveProviderModels();

    this.ref.searchInput.oninput = (e) => {
      this._filterQuery = e.target.value.toLowerCase();
      this._renderDirectory();
    };
  }

  _renderProviderTabs() {
    let providers = this._providers ?? MODEL_PROVIDERS;
    if (!providers.includes(this._activeProvider)) this._activeProvider = providers[0];

    let showDirectory = this._activeProvider === 'opencode';
    this.$ = {
      providerTabs: providers.map((provider) => ({
        provider,
        tabClass: `pm-provider-tab${provider === this._activeProvider ? ' active' : ''}`,
        variant: provider === this._activeProvider ? 'primary' : '',
      })),
      directoryHidden: !showDirectory,
    };

    if (showDirectory) this._renderDirectory();

    this._renderProviderAuthSummary();
    this._renderProviderAuth();
    this._renderModelList();
  }

  _renderProviderAuthSummary() {
    let claude = this._providerAuth?.providers?.claude;
    let banners = [];
    if (claude?.installed && claude.authenticated === false) {
      let detail = claude.localCredentialsPresent
        ? tPortal('text.claudeCodeLocalCredentialsRejected')
        : tPortal('text.claudeCodeLoginHint');
      banners.push({
        actionKey: 'claude-login',
        status: 'warning',
        icon: 'warning',
        title: tPortal('text.claudeCodeNotLoggedIn'),
        detail,
        actionLabel: this._claudeLoginStarting
          ? tPortal('text.claudeCodeLoginStarting')
          : tPortal('text.claudeCodeLoginAction'),
        actionIcon: this._claudeLoginStarting ? 'progress_activity' : 'login',
        actionIconClass: this._claudeLoginStarting
          ? 'material-symbols-outlined stg-spin'
          : 'material-symbols-outlined',
        hasAction: true,
        actionDisabled: this._claudeLoginStarting,
      });
    }
    this.$ = {
      hasProviderAuthSummary: banners.length > 0,
      providerAuthBanners: banners,
    };
  }

  async _startClaudeLogin() {
    this._claudeLoginStarting = true;
    this._renderProviderAuthSummary();
    try {
      let res = await fetch('/api/settings/provider-auth/claude/login', { method: 'POST' });
      let body = await res.json().catch(() => ({}));
      if (!res.ok || body.error) {
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      setStatus(this.ref.restartStatus, tPortal('text.claudeCodeLoginStarted'), 'warning');
      setTimeout(() => this._refreshProviderAuth({ notify: true, quiet: false }), 3000);
    } catch (e) {
      setStatus(
        this.ref.restartStatus,
        tPortal('text.claudeCodeLoginFailed', { message: e.message }),
        'error',
      );
    } finally {
      this._claudeLoginStarting = false;
      this._renderProviderAuthSummary();
    }
  }

  _renderProviderAuth() {
    let auth = this._providerAuth?.providers?.[this._activeProvider];
    if (!auth) {
      this.$ = { providerAuthVisible: false };
      return;
    }
    let { status, title, details } = buildProviderAuthView(this._activeProvider, auth);
    this.$ = {
      providerAuthVisible: true,
      providerAuthCardStatus: status,
      providerAuthCardIcon: AUTH_STATUS_ICONS[status] || 'info',
      providerAuthCardTitle: title,
      providerAuthCardDetail: details.join(' · ') || '—',
    };
  }

  _renderModelList() {
    let models = this._userModels[this._activeProvider] || [];
    let suggestions = buildModelSuggestions(this._activeProvider, this._defaultModels, this._codexModels, this._antigravityModels);
    this.$ = {
      hasModelSuggestions: suggestions.items.length > 0,
      modelSuggestionsLabel: suggestions.label,
      modelSuggestions: suggestions.items,
      modelsEmpty: models.length === 0,
      modelChips: models.map((modelId) => ({ modelId })),
    };
  }

  _filterQuery = '';
  _sortCol = 'name';
  _sortDir = 1; // 1 for ASC, -1 for DESC

  _renderDirectory() {
    let sortState = buildSortState(this._sortCol, this._sortDir);
    if (!this._cliModels || this._cliModels.length === 0) {
      this.$ = {
        ...sortState,
        directoryEmpty: true,
        directoryRows: [],
      };
      return;
    }

    let favs = this._userModels.opencode || [];
    let items = filterAndSortDirectory(
      this._cliModels,
      favs,
      this._filterQuery,
      this._sortCol,
      this._sortDir,
    );
    this.$ = {
      ...sortState,
      directoryEmpty: false,
      directoryRows: items.map((model) => buildDirectoryRow(model, favs.includes(model.id))),
    };
  }

  async _saveProviderModels() {
    this._setModelStatus(tPortal('text.saving'), 'muted');
    try {
      await fetch('/api/settings/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: this._activeProvider,
          models: this._userModels[this._activeProvider] || [],
        }),
      });
      this._setModelStatus(tPortal('text.saveSuccessful'), 'success');
    } catch (e) {
      this._setModelStatus(`Error: ${e.message}`, 'error');
    }
  }

  async _syncFromCli() {
    this.$ = {
      syncCliBusy: true,
      syncCliIconClass: 'material-symbols-outlined stg-spin',
      syncCliLabel: tPortal('text.discovering'),
    };
    try {
      let response = await fetch('/api/settings/models/refresh', { method: 'POST' });
      let r = await response.json();
      this._cliModels = r.models || [];
      this._codexModels = r.codexModels || this._codexModels;
      this._codexDiscovery = r.codexDiscovery || this._codexDiscovery;
      this._antigravityModels = r.antigravityModels || this._antigravityModels;
      this._antigravityDiscovery = r.antigravityDiscovery || this._antigravityDiscovery;
      this._defaultModels = r.defaultModels || this._defaultModels;
      this._providerAuth = r.providerAuth || this._providerAuth;
      this._renderProviderAuth();
      this._renderModelList();
      this._renderDirectory();
      if (!response.ok || r.ok === false) {
        let details = Object.values(r.errors || {}).join(' · ') || `HTTP ${response.status}`;
        throw new Error(details);
      }
      // Only the offered providers are named: a provider the policy disables was not asked for its models.
      let offered = this._providers ?? MODEL_PROVIDERS;
      let found = [
        offered.includes('opencode') ? tPortal('settings.discoveredOpencode', { count: r.count || 0 }) : '',
        offered.includes('codex') ? tPortal('settings.discoveredCodex', { count: r.codexCount || 0 }) : '',
        offered.includes('antigravity') ? `Antigravity: ${r.antigravityCount || 0}` : '',
      ].filter(Boolean);
      this._setModelStatus(
        found.length
          ? tPortal('settings.discovered', { list: found.join(', ') })
          : tPortal('settings.discoveryNone'),
        'accent',
      );
    } catch (e) {
      this._setModelStatus(`Sync failed: ${e.message}`, 'error');
    } finally {
      this.$ = {
        syncCliBusy: false,
        syncCliIconClass: 'material-symbols-outlined',
        syncCliLabel: tPortal('text.discoverUpdate'),
      };
    }
  }

  // An error stays until the next status; other statuses fade.
  _setModelStatus(msg, kind) {
    setStatus(this.ref.modelStatus, msg, kind);
    clearTimeout(this._modelStatusTimer);
    if (kind === 'error') return;
    this._modelStatusTimer = setTimeout(() => {
      if (this.ref.modelStatus.textContent === msg) this.ref.modelStatus.textContent = '';
    }, 3000);
  }
}

SettingsPanel.template = template;
SettingsPanel.rootStyles = cssShared + cssLocal;
SettingsPanel.reg('pg-settings-panel');
