import { Symbiote } from '@symbiotejs/symbiote';
import template from './Marketplace.tpl.js';
import { uiConfirm, sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { tPortal } from '../../common/localization.js';
import cssLocal from './Marketplace.css.js';
import './McpServerCard.js';
import './McpCatalogSection.js';
import './ContextCard.js';
import { state as dashState } from '../../dashboard-state.js';
import {
  availableMarketplaceServers,
  managedPlaywrightWarning,
  installedMarketplaceEntries,
  installedMarketplaceKey,
  serverLifecyclePresentation,
  withoutInstalledMarketplaceItem,
} from './managedPlaywrightPresentation.js';

/**
 * MCP Marketplace — curated catalog with categories, hot install/remove,
 * and custom server registration.
 *
 * API: /api/marketplace (GET), /api/marketplace/install (POST),
 *      /api/marketplace/install-custom (POST), /api/marketplace/remove (POST)
 */

// Provider names stay as they are; the other category labels come from the catalog.
let CATEGORY_META = {
  'rnd-pro':   { label: 'RND-PRO',   icon: 'science', accent: 'var(--sn-provider-rnd-pro-color)' },
  'google':    { label: 'Google',     icon: 'search', accent: 'var(--sn-provider-google-color)' },
  'official':  { label: tPortal('marketplace.category.official'), icon: 'check_circle', accent: 'var(--sn-provider-official-color)' },
  '3rd-party': { label: tPortal('marketplace.category.thirdParty'), icon: 'extension', accent: 'var(--sn-provider-rnd-pro-color)' },
  'community': { label: tPortal('marketplace.category.community'), icon: 'public', accent: 'var(--sn-provider-community-color)' },
};

let ICON_MAP = {
  'project-graph': 'bar_chart', 'agent-pool': 'smart_toy', 'filesystem': 'folder',
  'github': 'code', 'slack': 'chat', 'postgres': 'database', 'sqlite': 'dataset',
  'memory': 'memory', 'puppeteer': 'smart_display', 'brave-search': 'search', 'fetch': 'public',
  'sequential-thinking': 'account_tree', 'google-maps': 'map', 'gdrive': 'folder_open',
  'docker': 'directions_boat', 'git': 'edit', 'sentry': 'bug_report', 'linear': 'assignment',
};

function removalRequest(name, managed) {
  return {
    url: managed ? '/api/marketplace/playwright' : '/api/marketplace/remove',
    body: JSON.stringify(managed ? { action: 'remove' } : { name }),
  };
}

class Marketplace extends Symbiote {

  init$ = {
    serverCount: 0,
    installedItems: [],
    installedEmptyMessage: '',
    installedEmptyIcon: '',
    managedWarning: '',
    catalogSections: [],
    contextItems: [],
    contextEmptyMessage: '',
    onServerAction: (e) => {
      let host = this._getItemHost(e, 'mp-server-card');
      if (!host) return;
      let btn = this._getEventButton(e);
      if (btn?.dataset?.managedAction === 'remove') {
        this._removeServer(host.$.name, host, btn);
      } else if (btn?.dataset?.managedAction === 'provision') {
        this._installFromCatalog(host.$.name, btn, host);
      } else if (host.$.action === 'managed-retry') {
        this._installFromCatalog(host.$.name, btn, host);
      } else if (host.$.action === 'managed-toggle') {
        this._toggleManagedPlaywright(host, btn);
      } else if (host.$.action === 'managed-cleanup') {
        this._removeServer(host.$.name, host, btn);
      } else if (host.$.action === 'managed-unsupported') {
        return;
      } else if (host.$.action === 'remove') {
        this._removeServer(host.$.name, host, btn);
      } else {
        this._installFromCatalog(host.$.name, btn, host);
      }
    },
    onContextInstall: (e) => {
      let host = this._getItemHost(e, 'mp-context-card');
      let btn = this._getEventButton(e);
      if (!host || !btn) return;
      this._installContextItem(host.$.description, btn.dataset.dest, host);
    },
  };

  initCallback() {
    this._setupModeToggle();
    this._setupTabs();
    this._setupSearch();
    this._setupCustomForm();
    this.loadServers();
    this.loadOpenMemory();
  }

  _setupModeToggle() {
    let btns = this.ref.modeToggle.querySelectorAll('sn-button');
    for (let btn of btns) {
      btn.onclick = () => {
        for (let b of btns) {
          b.classList.remove('active');
          b.removeAttribute('variant');
        }
        btn.classList.add('active');
        btn.setAttribute('variant', 'primary');
        
        let mode = btn.dataset.mode;
        this.ref.serversSection.hidden = mode !== 'servers';
        this.ref.contextSection.hidden = mode !== 'context';
      };
    }
  }

  _setupTabs() {
    let tabs = this.ref.tabBar.querySelectorAll('.mp-tab');
    for (let tab of tabs) {
      tab.onclick = () => {
        for (let t of tabs) {
          t.classList.remove('active');
          t.removeAttribute('variant');
        }
        tab.classList.add('active');
        tab.setAttribute('variant', 'primary');
        let target = tab.dataset.tab;
        this.ref.installedTab.hidden = target !== 'installed';
        this.ref.catalogTab.hidden = target !== 'catalog';
        this.ref.customTab.hidden = target !== 'custom';
        // Kept in the layout so the toolbar height does not change on the Custom tab.
        this.ref.searchBar.style.visibility = target === 'custom' ? 'hidden' : '';
      };
    }
  }

  _setupSearch() {
    this.ref.searchInput.oninput = () => {
      let q = this.ref.searchInput.value.toLowerCase();
      let cards = /** @type {NodeListOf<HTMLElement>} */ (this.querySelectorAll('mp-server-card, mp-context-card'));
      for (let card of cards) {
        card.hidden = !card.textContent.toLowerCase().includes(q);
      }
    };
  }

  _setupCustomForm() {
    this.ref.customInstallBtn.onclick = () => this._installCustom();
  }

  async loadServers() {
    try {
      let res = await fetch('/api/marketplace');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let data = await res.json();
      this.$.managedWarning = managedPlaywrightWarning(data.managed?.playwright?.warning);

      let managed = data.managed?.playwright;
      let installedArray = installedMarketplaceEntries(data.installed, managed);
      this.$.serverCount = installedArray.length;
      this._installedNames = new Set(Object.keys(data.installed));
      this._managedPlaywrightListed = Boolean(managed?.installationPresent || managed?.installed
        || managed?.removalPending || managed?.settingsValid === false);
      if (this._managedPlaywrightListed) {
        this._installedNames.add('playwright');
      }
      this._registry = data.available || [];
      this._categories = data.categories || {};

      this._renderInstalled(installedArray);
      this._renderCatalog();
    } catch (err) {
      console.error('[ERROR] [marketplace] Failed to load:', err);
      this.set$({
        installedItems: [],
        installedEmptyMessage: tPortal('text.failedLoadMcpServers'),
        installedEmptyIcon: '',
      });
    }
  }

  _getSourceHost(source) {
    if (!source) return '';
    try {
      return new URL(source).hostname;
    } catch {
      return '';
    }
  }

  _toServerItem(key, server, isInstalled) {
    let icon = ICON_MAP[key] || 'bolt';
    let desc = server.managedStatus?.reason
      || server.description
      || `${server.command} ${(server.args || []).join(' ')}`;
    let accent = CATEGORY_META[server.category]?.accent || 'var(--sn-provider-default-color)';
    let gradient = `linear-gradient(135deg, ${accent}, color-mix(in srgb, ${accent} 70%, var(--sn-sys-surface)))`;
    return {
      name: key,
      itemKey: installedMarketplaceKey(key, Boolean(server.managedStatus)),
      description: desc,
      icon,
      gradient,
      sourceHost: this._getSourceHost(server.source),
      envHint: server.envHint ? tPortal('text.requiresList', { items: server.envHint.join(', ') }) : '',
      ...serverLifecyclePresentation(server, isInstalled),
    };
  }

  _renderInstalled(servers) {
    if (!servers.length) {
      this.set$({
        installedItems: [],
        installedEmptyMessage: tPortal('text.noMcpServersInstalled'),
        installedEmptyIcon: 'inventory_2',
      });
      return;
    }

    this.set$({
      installedEmptyMessage: '',
      installedEmptyIcon: '',
      installedItems: servers.map(server => this._toServerItem(server.name, server, true)),
    });
  }

  _renderCatalog() {
    let order = ['rnd-pro', 'official', 'google', 'community'];
    let sections = [];

    for (let catKey of order) {
      let servers = this._categories[catKey];
      if (!servers || !servers.length) continue;

      // Filter out already installed
      let available = availableMarketplaceServers(
        servers,
        this._installedNames,
        this._managedPlaywrightListed,
      );
      if (!available.length) continue;

      let meta = CATEGORY_META[catKey] || { label: catKey, icon: 'inventory_2' };
      sections.push({
        categoryLabel: meta.label,
        categoryIcon: meta.icon,
        badgeClass: `mp-category-badge mp-badge-${catKey}`,
        count: available.length,
        catalogItems: available.map(server => this._toServerItem(server.name, server, false)),
      });
    }

    this.$.catalogSections = sections;
  }

  _getEventButton(e) {
    return e.target?.closest?.('sn-button,button')
      || e.composedPath?.().find(el => ['SN-BUTTON', 'BUTTON'].includes(el?.tagName));
  }

  _getItemHost(e, tagName) {
    let lowerTag = tagName.toLowerCase();
    return e.composedPath?.().find(el => el?.tagName?.toLowerCase() === lowerTag)
      || e.target?.closest?.(lowerTag)
      || e.target?.getRootNode?.().host;
  }

  async _installFromCatalog(name, btn, card) {
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = tPortal('text.installing');
    try {
      let res = await fetch('/api/marketplace/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      let data = await res.json();
      if (!res.ok) throw new Error(data.error || tPortal('text.installFailed'));
      let installWarning = managedPlaywrightWarning(data.warning);

      // Hot success — update UI
      btn.textContent = tPortal('text.installedCheck');
      card.classList.add('mp-card-installed');
      this._installedNames.add(name);
      this.$.serverCount = this._installedNames.size;
      // Refresh installed tab
      await this.loadServers();
      if (installWarning) this.$.managedWarning = installWarning;
    } catch (err) {
      btn.textContent = tPortal('text.install');
      alert(tPortal('text.installFailedWithMessage', { message: err.message }));
    } finally {
      btn.disabled = false;
    }
  }

  async _removeServer(name, card, btn = null) {
    let confirmation = card.$.managed
      ? tPortal('text.removeManagedBrowserConfirm')
      : tPortal('text.removeServerConfirm', { name });
    if (!(await uiConfirm(confirmation))) return;
    btn ||= card.shadowRoot?.querySelector('.mp-card-toggle');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = tPortal('text.removing');
    try {
      let managed = card.$.managed;
      let request = removalRequest(name, managed);
      let res = await fetch(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: request.body,
      });
      let data = await res.json();
      if (!res.ok) throw new Error(data.error || tPortal('text.removeFailed'));
      let removalWarning = managedPlaywrightWarning(data.warning);
      this.$.managedWarning = removalWarning;

      if (data.removalPending) {
        await this.loadServers();
        btn.disabled = false;
        if (removalWarning) this.$.managedWarning = removalWarning;
        return;
      }
      this._completeServerRemoval(name, card);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = card.$.managed
        ? tPortal('text.removeManagedBrowser')
        : tPortal('text.remove');
      alert(tPortal('text.removeFailedWithMessage', { message: err.message }));
    }
  }

  _completeServerRemoval(name, card) {
    card.classList.add('mp-card-removing');
    setTimeout(() => {
      let remaining = withoutInstalledMarketplaceItem(this.$.installedItems, card.$.itemKey);
      if (!remaining.length) {
        this._renderInstalled([]);
      } else {
        this.$.installedItems = remaining;
      }
    }, 300);
    let anotherPlaywright = this.$.installedItems.some(item =>
      item.name === name && item.itemKey !== card.$.itemKey);
    if (card.$.managed) this._managedPlaywrightListed = false;
    if (!anotherPlaywright) this._installedNames.delete(name);
    this.$.serverCount = this.$.installedItems.length - 1;
    this._renderCatalog();
  }

  async _toggleManagedPlaywright(card, btn) {
    if (!btn) return;
    let action = card.$.managedEnabled ? 'disable' : 'enable';
    btn.disabled = true;
    try {
      let res = await fetch('/api/marketplace/playwright', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      let data = await res.json();
      if (!res.ok) throw new Error(data.error || tPortal('text.installFailed'));
      await this.loadServers();
    } catch (error) {
      alert(tPortal('text.installFailedWithMessage', { message: error.message }));
    } finally {
      // A keyed card keeps the same button when its label changes.
      btn.disabled = false;
    }
  }

  async _installCustom() {
    let name = this.ref.customName.value.trim();
    let command = this.ref.customCommand.value.trim();
    let argsStr = this.ref.customArgs.value.trim();
    let envStr = this.ref.customEnv.value.trim();

    let status = this.ref.customStatus;
    status.className = 'mp-form-status';
    status.textContent = '';

    if (!name || !command) {
      status.className = 'mp-form-status error';
      status.textContent = tPortal('text.nameCommandRequired');
      return;
    }

    let args = argsStr ? argsStr.split(',').map(a => a.trim()).filter(Boolean) : [];
    let env = {};
    if (envStr) {
      for (let line of envStr.split('\n')) {
        let eq = line.indexOf('=');
        if (eq > 0) env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
      }
    }

    let btn = this.ref.customInstallBtn;
    btn.disabled = true;

    try {
      let body = { name, command, args };
      if (Object.keys(env).length) body.env = env;

      let res = await fetch('/api/marketplace/install-custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      let data = await res.json();
      if (!res.ok) throw new Error(data.error || tPortal('text.installFailed'));

      status.className = 'mp-form-status success';
      status.textContent = tPortal('text.installedAndStarted', { name });
      this.ref.customName.value = '';
      this.ref.customCommand.value = '';
      this.ref.customArgs.value = '';
      this.ref.customEnv.value = '';
      this._installedNames.add(name);
      this.$.serverCount = this._installedNames.size;
      this.loadServers();
    } catch (err) {
      status.className = 'mp-form-status error';
      status.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }
  async loadOpenMemory() {
    this.set$({
      contextItems: [],
      contextEmptyMessage: tPortal('text.openMemoryNotConnected'),
    });
  }

  _renderContextItems(paths) {
    if (!paths || paths.length === 0) {
      this.set$({
        contextItems: [],
        contextEmptyMessage: tPortal('text.noContextItemsFound'),
      });
      return;
    }

    this.set$({
      contextEmptyMessage: '',
      contextItems: paths.map((p) => {
        // e.g. "rules/core-workflow.md"
        let parts = p.split('/');
        let category = parts.length > 1 ? parts[0] : 'general';
        let filename = parts.pop();
        let icon = category === 'rules' ? 'description' : category === 'workflows' ? 'sync' : category === 'templates' ? 'insert_drive_file' : 'lightbulb';

        return {
          title: filename,
          description: p,
          type: category,
          icon,
          status: '',
          isError: false,
          installingProject: false,
          installingTeam: false,
        };
      }),
    });
  }

  async _installContextItem(itemPath, destination, card) {
    let loadingKey = destination === 'team' ? 'installingTeam' : 'installingProject';
    card.$[loadingKey] = true;
    card.$.status = '';
    card.$.isError = false;

    try {
      if (destination === 'project' && !dashState.activeProjectId) {
        throw new Error(tPortal('text.noActiveProjectInstall'));
      }

      throw new Error(tPortal('text.openMemoryUnavailable'));
    } catch (err) {
      console.error(err);
      card.$.status = tPortal('text.errorWithMessage', { message: err.message });
      card.$.isError = true;
    } finally {
      card.$[loadingKey] = false;
    }
  }
}

Marketplace.template = template;
Marketplace.rootStyles = cssShared + cssLocal;
Marketplace.reg('pg-marketplace');

export { Marketplace };
export default Marketplace;
