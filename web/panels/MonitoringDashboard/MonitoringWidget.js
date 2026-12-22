import { Symbiote } from '@symbiotejs/symbiote';
import { getJson, isAbortError, requestSignal } from '../../common/http.js';
import { tPortal } from '../../common/localization.js';
import { createPanelPolling } from '../../common/panel-polling.js';
import { stateSync } from '../../state-sync.js';
import {
  createQuotaReset,
  readSubscription,
  subscribeHost,
  subscriptionWindows,
} from '../../services/monitoring-sources.js';
import { portalCycle } from '../../services/portal-client.js';
import { renderTrends, renderProcessTree } from '../RuntimeControl/host-monitor.js';
import { STATE_KEYS, widgetRows } from './widget-rows.js';
import { WIDGET_ROUTES } from './dashboard-layout.js';
import template, { monitorRowTemplate } from './MonitoringWidget.tpl.js';
import '../OpsPanel/OpsPanel.js';

const HOST_WIDGETS = new Set(['trends', 'tasks', 'agents', 'processes']);
const CUSTOM_WIDGETS = new Set(['processes', 'trends', 'activity', 'graph']);
const STREAM_KEYS = { processes: 'runtime', workspace: 'workspaces', subscription: 'quota' };
const LOADERS = {
  processes: signal => getJson('/api/runtime', { signal }),
  workspace: signal => getJson('/api/workspaces', { signal }),
  subscription: async signal => ({ quota: await readSubscription({ signal }) }),
};

class MonitoringWidgetRow extends Symbiote {
  _tableLoaded = false;

  init$ = {
    label: '',
    value: '',
    href: '',
    table: null,
    hideTable: true,
    hideRow: false,
    hideLink: true,
    hidePlainLabel: false,
  };

  /** @returns {void} */
  initCallback() {
    this.sub('table', (table) => {
      this._tableLoaded = false;
      if (table && this.ref.details?.open && this.ref.table) {
        this._tableLoaded = true;
        this.ref.table.setData(table);
      }
    });
  }

  onToggle() {
    if (!this.ref.details?.open || this._tableLoaded || !this.$.table || !this.ref.table) return;
    this._tableLoaded = true;
    this.ref.table.setData(this.$.table);
  }
}
MonitoringWidgetRow.template = monitorRowTemplate;
MonitoringWidgetRow.reg('pg-monitor-row');

// Panel Layout can reuse a connected element for a different widget. Reset its source and content together.
class MonitoringWidget extends Symbiote {
  _key = '';
  _unsubs = [];
  _host = null;
  _data = null;
  _failure = '';
  _signature = '';
  _visible = false;
  _suspended = false;
  _active = false;
  _resetQuota = createQuotaReset(() => this._render());

  init$ = {
    titleText: '',
    detailsHref: '',
    messageText: '',
    hasIssue: false,
    rows: [],
    hideRows: false,
    hideCustom: true,
  };

  set widgetId(key) {
    if (this._key === key) return;
    this._stop();
    this._key = key;
    this._host = null;
    this._data = null;
    this._failure = '';
    this._signature = '';
    if (this._resize) this._configure();
  }

  /** @returns {void} */
  initCallback() {
    this._resize = new ResizeObserver(([entry]) => {
      let visible = entry.contentRect.width > 0 && entry.contentRect.height > 0;
      if (this._visible === visible) return;
      this._visible = visible;
      cancelAnimationFrame(this._frame);
      this._frame = requestAnimationFrame(() => this._sync());
    });
    this._configure();
  }

  _configure() {
    let { content, customContent } = this.ref;
    let isCustom = CUSTOM_WIDGETS.has(this._key);
    this.dataset.widget = this._key;
    this.$.titleText = tPortal('monitor.' + this._key);
    this.$.detailsHref = WIDGET_ROUTES[this._key] || '';
    this.$.messageText = '';
    this.$.hasIssue = false;
    this.$.rows = [];
    this.$.hideRows = isCustom;
    this.$.hideCustom = !isCustom;
    content.className = 'md-content';
    customContent.treeSignature = '';
    customContent.replaceChildren();
    if (this._key === 'processes' || this._key === 'trends') content.classList.add('rtc-' + this._key);
    this._resize.observe(this);
    this._sync();
  }

  /** @returns {void} */
  destroyCallback() {
    this._resize?.disconnect();
    cancelAnimationFrame(this._frame);
    this._stop();
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  suspendLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this._suspended = true;
    this._stop();
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  resumeLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this._suspended = false;
    this._sync();
  }

  _sync() {
    if (!this._visible || this._suspended || !this.isConnected) return this._stop();
    if (this._active) return;
    this._active = true;
    let key = this._key;
    if (key === 'activity' || key === 'graph') {
      let tag = key === 'activity' ? 'pg-ops-panel' : 'pg-live-orchestration';
      let previous = this.ref.customContent.querySelector(tag);
      if (previous) previous.resumeLayout?.();
      else this.ref.customContent.replaceChildren(document.createElement(tag));
      return;
    }
    for (let path of STATE_KEYS[key] || []) {
      this._unsubs.push(stateSync.on(path, () => this._render()));
    }
    let source = portalCycle && STREAM_KEYS[key];
    if (HOST_WIDGETS.has(key) || source) {
      this._unsubs.push(subscribeHost(host => {
        this._host = host;
        if (source) {
          this._failure = host.errors[source] || '';
          this._data = key === 'subscription' && host.updatedAt ? { quota: host.quota } : host[source];
        }
        this._render();
      }));
    }
    if (!portalCycle && LOADERS[key]) {
      let polling = createPanelPolling([{ everyMs: key === 'processes' ? 5000 : 30000, run: () => this._refresh() }]);
      polling.connect();
      this._unsubs.push(polling.disconnect);
      this._refresh();
    }
    this._render();
  }

  _stop() {
    this._active = false;
    this._resetQuota();
    this._request?.abort();
    this._request = null;
    for (let unsubscribe of this._unsubs.splice(0)) unsubscribe();
    if (!this._resize) return;
    if (this._key === 'graph') this.ref.customContent.firstElementChild?.suspendLayout?.();
    if (this._key === 'activity') this.ref.customContent.replaceChildren();
  }

  async _refresh() {
    if (this._request) return;
    let controller = new AbortController();
    this._request = controller;
    try {
      let data = await LOADERS[this._key](requestSignal({ signal: controller.signal, timeoutMs: 10000 }));
      if (controller.signal.aborted) return;
      this._data = data;
      this._failure = '';
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) return;
      this._failure = error.message;
    } finally {
      if (this._request === controller) this._request = null;
    }
    this._render();
  }

  _render() {
    let key = this._key;
    if (key === 'subscription') this._resetQuota(this._data?.quota);
    let { customContent } = this.ref;
    let host = this._host?.data;
    let error = this._failure || (HOST_WIDGETS.has(key) && this._host?.error);
    let paths = STATE_KEYS[key] || [];
    let state = Object.fromEntries(paths.map(path => [path, stateSync.get(path)]));
    let pending = (LOADERS[key] && !this._data) || (HOST_WIDGETS.has(key) && !host)
      || (paths.length && !state[paths[0]]);
    this.$.hasIssue = Boolean(error);
    let text = pending ? tPortal('text.loading') : '';
    if (error) {
      let stale = key === 'subscription' ? subscriptionWindows(this._data?.quota).length > 0 : !pending;
      text = tPortal(stale ? 'monitor.stale' : 'text.errorWithMessage', { message: error, error });
    }
    let rows = widgetRows(key, state, host, this._data);
    if (!rows.length && !text && STATE_KEYS[key]) text = tPortal('monitor.empty');
    if (this.$.messageText !== text) this.$.messageText = text;
    if (key === 'processes') return renderProcessTree(customContent, host, this._data?.instances);
    if (key === 'trends') return renderTrends(customContent, this._host?.history || []);
    let signature = JSON.stringify(rows);
    if (this._signature === signature) return;
    this._signature = signature;
    this.$.rows = rows.map(({ label, value, href, table }) => ({
      label: String(label ?? ''),
      value: String(value ?? ''),
      href: href || '',
      table: table || null,
      hideTable: !table,
      hideRow: Boolean(table),
      hideLink: !href,
      hidePlainLabel: Boolean(href),
    }));
  }
}

MonitoringWidget.template = template;
MonitoringWidget.reg('pg-monitor-widget');
