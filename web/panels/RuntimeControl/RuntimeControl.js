import { Symbiote } from '@symbiotejs/symbiote';
import { getRoute, parseQuery } from 'symbiote-ui/layout';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import 'symbiote-ui/ui/layout';
import { tPortal } from '../../common/localization.js';
import { createPanelPolling } from '../../common/panel-polling.js';
import { createLatest } from '../../common/request-scope.js';
import { readHost, subscribeHost } from '../../services/monitoring-sources.js';
import { portalCycle } from '../../services/portal-client.js';
import { renderTrends, renderProcessTree, focusLease } from './host-monitor.js';
import cssMonitor from './host-monitor.css.js';
import cssLocal from './RuntimeControl.css.js';
import { createDevPlaneRuntimeSummary } from './dev-plane-summary.js';
import { HostResourcesView } from './host-resources-view.js';
import { WorkspacesView } from './workspaces-view.js';
import template from './RuntimeControl.tpl.js';
import './InstanceItem.js';
import './RuntimeActivation.js';
import './DesktopRelease.js';

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '-';
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;

  let days = Math.floor(seconds / 86400);
  let hours = Math.floor((seconds % 86400) / 3600);
  let minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/**
 * @param {string} label
 * @param {string} value
 * @param {string} [note]
 * @param {{variant?: string}} [options]
 * @returns {HTMLElement}
 */
function summaryCard(label, value, note = '', options = {}) {
  let card = document.createElement('sn-card');
  card.className = 'rtc-summary-card';
  if (options.variant) card.dataset.variant = options.variant;

  card.append(metricElement(label, value));

  if (note) {
    let noteEl = document.createElement('div');
    noteEl.className = 'rtc-summary-note';
    noteEl.textContent = note;
    card.append(noteEl);
  }

  return card;
}

/**
 * Card with a title row, a status and a grid of labelled values (the instance row layout).
 * @param {string} title
 * @param {string} status
 * @param {Array<{label: string, value: string}>} fields
 * @param {{variant?: string, note?: string}} [options]
 * @returns {HTMLElement}
 */
function detailCard(title, status, fields, options = {}) {
  let card = document.createElement('sn-card');
  card.className = 'rtc-instance';

  let head = document.createElement('div');
  head.className = 'rtc-instance-head';

  let titleEl = document.createElement('div');
  titleEl.className = 'rtc-instance-name';
  titleEl.textContent = title;
  titleEl.title = title;

  let statusEl = document.createElement('div');
  statusEl.className = 'rtc-status';
  if (options.variant) statusEl.dataset.variant = options.variant;
  let dot = document.createElement('span');
  dot.className = 'rtc-status-dot';
  let statusText = document.createElement('span');
  statusText.textContent = status;
  statusEl.append(dot, statusText);
  head.append(titleEl, statusEl);

  let metrics = document.createElement('div');
  metrics.className = 'rtc-metrics';
  metrics.append(...fields.map(field => metricElement(field.label, field.value)));
  card.append(head, metrics);

  if (options.note) {
    let noteEl = document.createElement('div');
    noteEl.className = 'rtc-summary-note';
    noteEl.textContent = options.note;
    card.append(noteEl);
  }

  return card;
}

function metricElement(label, value) {
  let metric = document.createElement('sn-metric');
  metric.setAttribute('variant', 'stacked');

  let labelEl = document.createElement('span');
  labelEl.slot = 'label';
  labelEl.textContent = label;

  let valueEl = document.createElement('span');
  valueEl.className = 'rtc-value';
  valueEl.slot = 'value';
  valueEl.textContent = value;
  valueEl.title = value;

  metric.append(labelEl, valueEl);
  return metric;
}

function formatNumber(value) {
  return Number.isFinite(value) ? String(value) : '-';
}

function formatStartedAt(startedAt) {
  if (!startedAt) return '-';
  let timestamp = Number(startedAt);
  if (!Number.isFinite(timestamp)) return '-';
  let millis = timestamp < 10000000000 ? timestamp * 1000 : timestamp;
  return formatDuration((Date.now() - millis) / 1000);
}

function readCount(value) {
  let count = Number(value);
  return Number.isFinite(count) ? count : 0;
}

function isActiveInstance(instance) {
  if (instance?.connected === true || instance?.active === true) return true;
  if (instance?.status === 'active' || instance?.status === 'running' || instance?.status === 'connected') return true;
  return Boolean(instance?.pid);
}

async function fetchJson(path) {
  let res = await fetch(path);
  if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
  return res.json();
}

export class RuntimeControl extends Symbiote {
  init$ = {
    instances: [],
  };
  // Refreshes while the panel is shown; a hidden or moved panel pauses.
  _polling = createPanelPolling([
    {
      everyMs: 5000,
      run: () => this.loadRuntime({ silent: true }),
    },
  ]);

  _requests = createLatest();
  _hasRuntime = false;
  _focusedLease = '';
  _suspended = false;
  _revision = 0;
  _stopHost = null;
  _inventorySignature = '';
  _runtimeSignature = '';

  _focusOperation = () => {
    let route = getRoute();
    let lease = route.panel === 'runtime' ? parseQuery(route.query).lease : '';
    if (!lease) this._focusedLease = '';
    if (!lease || lease === this._focusedLease || !this.ref.processes || !this.offsetWidth) return;
    if (focusLease(this.ref.processes, lease)) this._focusedLease = lease;
  };

  initCallback() {
    window.addEventListener('hashchange', this._focusOperation);
    // Switching the panel type can hide this cached element without disconnecting it.
    this._visibility = new ResizeObserver(() => this._syncVisibility());
    this._visibility.observe(this);
    this.ref.refreshBtn.onclick = () => this.loadRuntime();
    this._hostView = new HostResourcesView({
      summary: this.ref.hostSummary,
      notes: this.ref.hostNotes,
      sampled: this.ref.hostSampled,
      queue: this.ref.hostQueue,
      leases: this.ref.hostLeases,
      history: this.ref.hostHistory,
    }, tPortal, {
      summaryCard,
      detailCard,
      formatDuration,
    });
    this._workspacesView = new WorkspacesView({
      summary: this.ref.workspacesSummary,
      list: this.ref.workspacesList,
      dryRun: this.ref.workspacesDryRun,
      dryRunResult: this.ref.workspacesDryRunResult,
    }, tPortal, {
      summaryCard,
      detailCard,
    }, () => this.loadRuntime({ silent: true }));
    if (!portalCycle) this.loadRuntime();
  }

  connectedCallback() {
    super.connectedCallback();
    if (!portalCycle) this._polling.connect();
    else if (this._hostView) this._syncVisibility();
  }

  disconnectedCallback() {
    this._pause();
    this._polling.disconnect();
    super.disconnectedCallback();
  }

  /** @returns {void} */
  destroyCallback() {
    this._pause();
    this._visibility?.disconnect();
    window.removeEventListener('hashchange', this._focusOperation);
  }

  _pause() {
    this._revision++;
    this._stopHost?.();
    this._stopHost = null;
    this._polling.suspend();
  }

  _syncVisibility() {
    if (!this.isConnected || this._suspended || !this.offsetWidth || !this.offsetHeight) return this._pause();
    if (!portalCycle) return this._polling.resume();
    if (this._stopHost) return;
    this._stopHost = subscribeHost(host => {
      this._revision++;
      this._renderReadout(host, host.runtime, host.workspaces, host.errors);
    });
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  suspendLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this._suspended = true;
    this._pause();
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  resumeLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this._suspended = false;
    if (this._hostView) this._syncVisibility();
  }

  // One request at a time: a press during a poll joins it. A failed poll keeps the last state and its update time,
  // under a warning that it is the last known state, instead of replacing it with dashes.
  loadRuntime(options = {}) {
    return this._requests.run({
      project: 'global',
      tab: 'runtime',
      panel: 'runtime-control',
      operation: 'load',
    }, () => this._loadRuntime(options));
  }

  async _loadRuntime(options) {
    let revision = this._revision;
    if (!options.silent) {
      this.ref.refreshBtn.loading = true;
      if (!this._hasRuntime) this._setBanner('loading', tPortal('text.loadingRuntimeStatus'));
    }
    let [runtimeResult, hostResult, workspacesResult] = await Promise.allSettled([
      fetchJson('/api/runtime'),
      readHost(portalCycle || !options.silent),
      fetchJson('/api/workspaces'),
    ]);
    this.ref.refreshBtn.loading = false;
    if (revision !== this._revision) return;
    let host = hostResult.status === 'fulfilled' ? hostResult.value : { error: hostResult.reason.message };
    this._renderReadout(host, runtimeResult.status === 'fulfilled' ? runtimeResult.value : null,
      workspacesResult.status === 'fulfilled' ? workspacesResult.value : null, {
        runtime: runtimeResult.status === 'rejected' ? runtimeResult.reason.message : '',
        workspaces: workspacesResult.status === 'rejected' ? workspacesResult.reason.message : '',
      });
  }

  _renderReadout(host, runtime, workspaces, errors) {
    this._hostView.render(host.data, host.error);
    if (host.error && host.data) this.ref.hostNotes.textContent = tPortal('monitor.stale', { error: host.error });
    renderTrends(this.ref.hostTrends, host.history || []);
    let inventory = JSON.stringify([workspaces, errors.workspaces]);
    if (inventory !== this._inventorySignature) {
      this._workspacesView.render(workspaces, errors.workspaces || '');
      this._inventorySignature = inventory;
    }
    renderProcessTree(this.ref.processes, host.data, runtime?.instances);
    this._focusOperation();
    let failure = errors.runtime;
    if (failure && this._hasRuntime && (runtime || !portalCycle)) {
      this._setBanner('warning', tPortal('runtime.stale', { errors: failure }));
      return;
    }
    let hasInstances = Array.isArray(runtime?.instances);
    let instances = hasInstances ? runtime.instances : [];
    let signature = JSON.stringify(runtime);
    if (signature !== this._runtimeSignature) {
      this._renderSummary(runtime?.server || null, instances, hasInstances, runtime?.devPlane);
      this._renderInstances(instances, hasInstances);
      this._runtimeSignature = signature;
    }
    if (!runtime && !failure) {
      this._hasRuntime = false;
      this.ref.updatedAt.textContent = '';
      this._setBanner('loading', tPortal('text.loadingRuntimeStatus'));
      return;
    }
    if (failure) {
      this._setBanner('error', tPortal('text.runtimeDataUnavailable', { errors: failure }));
      return;
    }
    this._hasRuntime = true;
    if (workspaces && errors.workspaces) this._setBanner('warning', tPortal('runtime.stale', { errors: errors.workspaces }));
    else this._clearBanner();
    this.ref.updatedAt.textContent = tPortal('text.updatedAt', { time: new Date().toLocaleTimeString() });
  }

  _renderSummary(status, instances, hasInstances, devPlane) {
    let activeInstances = instances.filter(isActiveInstance);
    let agents = readCount(status?.agents);
    let monitors = readCount(status?.monitors);
    let devPlaneSummary = createDevPlaneRuntimeSummary(devPlane, tPortal);

    this.ref.summaryGrid.replaceChildren(
      summaryCard(tPortal('text.uptime'), formatDuration(Number(status?.uptime)), status ? tPortal('text.portalProcess') : tPortal('text.statusUnavailable')),
      summaryCard(tPortal('text.agents'), status ? formatNumber(agents) : '-', tPortal('text.connectedMcpClients')),
      summaryCard(tPortal('text.monitors'), status ? formatNumber(monitors) : '-', tPortal('text.openMonitorSessions')),
      summaryCard(
        tPortal('text.instances'),
        hasInstances ? formatNumber(activeInstances.length) : '-',
        hasInstances ? tPortal('text.registeredCount', { count: instances.length }) : tPortal('text.instancesUnavailable'),
      ),
      summaryCard(devPlaneSummary.label, devPlaneSummary.value, devPlaneSummary.note, { variant: devPlaneSummary.variant }),
    );
  }

  _renderInstances(instances, hasInstances) {
    let activeInstances = instances.filter(isActiveInstance);
    this.$.instances = [];
    this.ref.instanceEmpty.hidden = true;
    this.ref.instanceEmpty.textContent = '';

    if (!hasInstances) {
      this._setInstancesEmpty(tPortal('text.instancesEndpointUnavailable'));
      return;
    }

    if (!instances.length) {
      this._setInstancesEmpty(tPortal('text.noInstancesReported'));
      return;
    }

    if (!activeInstances.length) {
      this._setInstancesEmpty(tPortal('text.noActiveInstancesDots'));
      return;
    }

    this.$.instances = activeInstances.map((instance) => ({
      name: instance.name || 'unknown',
      status: instance.status || tPortal('text.active'),
      pid: instance.pid ?? '-',
      port: instance.port ?? '-',
      agents: instance.agents ?? 0,
      uptime: formatStartedAt(instance.startedAt),
      project: instance.project || instance.projectPath || '-',
      command: instance.command || '-',
      prefix: instance.prefix || '-',
      location: this._instanceLocation(instance),
    }));
  }

  _setInstancesEmpty(message) {
    this.ref.instanceEmpty.hidden = false;
    this.ref.instanceEmpty.textContent = message;
  }

  _instanceLocation(instance) {
    if (instance.command === 'remote-client' && Array.isArray(instance.args) && instance.args[0]) {
      return instance.args[0];
    }
    return instance.host || 'localhost';
  }

  _setBanner(kind, message) {
    let variant = kind === 'loading' ? 'running' : kind;
    let banner = this.ref.stateBanner;
    // The same failure on the next poll is not announced again.
    if (!banner.hasAttribute('hidden') && banner.getAttribute('variant') === variant && banner.textContent === message) return;
    this.ref.stateBanner.removeAttribute('hidden');
    this.ref.stateBanner.setAttribute('variant', kind === 'loading' ? 'running' : kind);
    this.ref.stateBanner.textContent = message;
  }

  _clearBanner() {
    this.ref.stateBanner.setAttribute('hidden', '');
    this.ref.stateBanner.textContent = '';
    this.ref.stateBanner.removeAttribute('variant');
  }
}

RuntimeControl.template = template;
RuntimeControl.rootStyles = cssShared + cssLocal + cssMonitor;
RuntimeControl.reg('pg-runtime-control');

export default RuntimeControl;
