import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import { tPortal } from '../../common/localization.js';
import '../MonitoringDashboard/monitoring-locales.js';

/**
 * @param {string} kind
 * @param {string} id
 * @returns {string}
 */
export function orchestrationLink(kind, id) {
  return '#live-orchestration?' + new URLSearchParams({ [kind]: id });
}

function rowViewModel(row) {
  let taskId = row.taskId || '';
  let agentId = row.agentId || '';
  return {
    name: row.name || '—',
    status: row.status || '—',
    taskId,
    taskHref: taskId ? orchestrationLink('task', taskId) : '',
    hideTaskLink: !taskId,
    hideTaskDash: Boolean(taskId),
    agentId,
    agentHref: agentId ? orchestrationLink('agent', agentId) : '',
    hideAgentLink: !agentId,
    hideAgentDash: Boolean(agentId),
    pid: row.pid ?? '—',
    descendants: row.descendants ?? '—',
    project: row.project || '—',
  };
}

function treeRows(host, instances) {
  let services = (instances || []).map(instance => ({
    id: 'service:' + (instance.id || instance.prefix || instance.name) + ':' + instance.pid,
    name: instance.name || instance.command,
    status: instance.status || (instance.pid ? tPortal('text.active') : '—'),
    project: instance.project || instance.projectPath,
    pid: instance.pid,
    children: instance.pid ? [{ name: instance.command || tPortal('monitor.process'), pid: instance.pid }] : [],
  }));
  let operations = [...(host?.leases || []), ...(host?.waiting || [])].map(lease => {
    let children = [];
    if (lease.process) {
      let { name, rootPid, descendants } = lease.process;
      children.push({ name: name || tPortal('monitor.process'), pid: rootPid, descendants });
    }
    if (lease.holder) {
      children.push({ name: tPortal('monitor.owner'), pid: lease.holder.pid });
    }
    for (let { consumerId, pid, taskId, project } of lease.consumers || []) {
      children.push({ name: consumerId, pid, taskId, project });
    }
    return {
      id: lease.leaseId,
      name: lease.label || lease.profile,
      status: tPortal('host.state.' + lease.state),
      project: lease.project,
      agentId: lease.agentId,
      taskId: lease.taskId,
      pid: lease.process?.rootPid,
      children,
    };
  });
  return [...operations, ...services];
}

export class ProcessChild extends Symbiote {
  init$ = {
    name: '—',
    status: '—',
    taskId: '',
    taskHref: '',
    hideTaskLink: true,
    hideTaskDash: false,
    agentId: '',
    agentHref: '',
    hideAgentLink: true,
    hideAgentDash: false,
    pid: '—',
    descendants: '—',
    project: '—',
  };

  renderCallback() {
    this.setAttribute('role', 'row');
  }
}

ProcessChild.template = html`
<div class="rtc-tree-cell" role="cell" ${{ textContent: 'name' }}></div>
<div class="rtc-tree-cell" role="cell" ${{ textContent: 'status' }}></div>
<div class="rtc-tree-cell" role="cell">
  <a ${{ textContent: 'taskId', '@href': 'taskHref', '@hidden': 'hideTaskLink' }}></a>
  <span ${{ '@hidden': 'hideTaskDash' }}>—</span>
</div>
<div class="rtc-tree-cell" role="cell">
  <a ${{ textContent: 'agentId', '@href': 'agentHref', '@hidden': 'hideAgentLink' }}></a>
  <span ${{ '@hidden': 'hideAgentDash' }}>—</span>
</div>
<div class="rtc-tree-cell" role="cell" ${{ textContent: 'pid' }}></div>
<div class="rtc-tree-cell" role="cell" ${{ textContent: 'descendants' }}></div>
<div class="rtc-tree-cell" role="cell" ${{ textContent: 'project' }}></div>
`;

ProcessChild.reg('rc-process-child');

export class ProcessGroup extends Symbiote {
  init$ = {
    rowId: '',
    name: '—',
    status: '—',
    taskId: '',
    taskHref: '',
    hideTaskLink: true,
    hideTaskDash: false,
    agentId: '',
    agentHref: '',
    hideAgentLink: true,
    hideAgentDash: false,
    pid: '—',
    descendants: '—',
    project: '—',
    hideToggle: true,
    hidePlainName: false,
    isOpen: false,
    children: [],
    onToggle: (event) => {
      let open = Boolean(event.currentTarget.open);
      if (this.$.isOpen !== open) this.$.isOpen = open;
    },
  };

  renderCallback() {
    this.setAttribute('role', 'rowgroup');
    let syncOpen = () => {
      if (this.ref.details) this.ref.details.open = Boolean(this.$.isOpen);
    };
    this.sub('isOpen', syncOpen);
    this.sub('rowId', syncOpen);
  }
}

ProcessGroup.template = html`
<div class="rtc-tree-row" role="row" ${{ '@data-id': 'rowId' }}>
  <div class="rtc-tree-cell" role="cell">
    <details ref="details" ${{ '@data-id': 'rowId', '@hidden': 'hideToggle', ontoggle: 'onToggle' }}>
      <summary ${{ textContent: 'name' }}></summary>
    </details>
    <span ${{ textContent: 'name', '@hidden': 'hidePlainName' }}></span>
  </div>
  <div class="rtc-tree-cell" role="cell" ${{ textContent: 'status' }}></div>
  <div class="rtc-tree-cell" role="cell">
    <a ${{ textContent: 'taskId', '@href': 'taskHref', '@hidden': 'hideTaskLink' }}></a>
    <span ${{ '@hidden': 'hideTaskDash' }}>—</span>
  </div>
  <div class="rtc-tree-cell" role="cell">
    <a ${{ textContent: 'agentId', '@href': 'agentHref', '@hidden': 'hideAgentLink' }}></a>
    <span ${{ '@hidden': 'hideAgentDash' }}>—</span>
  </div>
  <div class="rtc-tree-cell" role="cell" ${{ textContent: 'pid' }}></div>
  <div class="rtc-tree-cell" role="cell" ${{ textContent: 'descendants' }}></div>
  <div class="rtc-tree-cell" role="cell" ${{ textContent: 'project' }}></div>
</div>
<div class="rtc-tree-children" ${{ itemize: 'children', 'item-tag': 'rc-process-child' }}></div>
`;

ProcessGroup.reg('rc-process-group');

export class ProcessTree extends Symbiote {
  init$ = {
    rows: [],
    hideTable: true,
    hideEmpty: false,
    emptyText: tPortal('monitor.empty'),
  };

  _treeSignature = '';
  _pendingTree = null;

  _onFocusIn = (event) => {
    let link = /** @type {HTMLElement} */ (event.target);
    if (link.localName !== 'a') return;
    let row = link.closest('[role="row"]');
    let status = row?.querySelector('.rtc-tree-cell:nth-child(2)');
    if (!status || !link.parentElement) return;
    let scroller = this.closest('.rtc-processes') || this;
    let covered = status.getBoundingClientRect().right - link.parentElement.getBoundingClientRect().left;
    if (covered > 0) scroller.scrollLeft -= Math.ceil(covered);
  };

  renderCallback() {
    this.addEventListener('focusin', this._onFocusIn);
    if (this._pendingTree) {
      let { host, instances } = this._pendingTree;
      this._pendingTree = null;
      this.updateTree(host, instances);
    }
  }

  destroyCallback() {
    this.removeEventListener('focusin', this._onFocusIn);
  }

  /**
   * @param {Record<string, any>} host
   * @param {Record<string, any>[]} instances
   */
  updateTree(host, instances) {
    if (!this.isConnected) {
      this._pendingTree = { host, instances };
      return;
    }
    let rows = treeRows(host, instances);
    let signature = JSON.stringify(rows);
    if (this._treeSignature === signature) return;
    this._treeSignature = signature;
    let opened = new Set(Array.from(/** @type {NodeListOf<HTMLDetailsElement>} */ (this.querySelectorAll('details[open]')), item => item.dataset.id));
    this.$.hideTable = !rows.length;
    this.$.hideEmpty = Boolean(rows.length);
    this.$.rows = rows.map(row => {
      let hasChildren = row.children.length > 0;
      return {
        ...rowViewModel(row),
        rowId: row.id,
        hideToggle: !hasChildren,
        hidePlainName: hasChildren,
        isOpen: hasChildren && opened.has(row.id),
        children: row.children.map(rowViewModel),
      };
    });
  }
}

ProcessTree.template = html`
<sn-empty-state class="rtc-host-empty" ${{ textContent: 'emptyText', '@hidden': 'hideEmpty' }}></sn-empty-state>
<div class="rtc-tree" role="table" ${{ '@hidden': 'hideTable' }}>
  <div class="rtc-tree-head" role="rowgroup">
    <div class="rtc-tree-row" role="row">
      <div class="rtc-tree-th" role="columnheader">${tPortal('monitor.operation')}</div>
      <div class="rtc-tree-th" role="columnheader">${tPortal('text.status')}</div>
      <div class="rtc-tree-th" role="columnheader">${tPortal('monitor.task')}</div>
      <div class="rtc-tree-th" role="columnheader">${tPortal('inspector.agent')}</div>
      <div class="rtc-tree-th" role="columnheader">PID</div>
      <div class="rtc-tree-th" role="columnheader">${tPortal('monitor.children')}</div>
      <div class="rtc-tree-th" role="columnheader">${tPortal('text.project')}</div>
    </div>
  </div>
  <div class="rtc-tree-body" ${{ itemize: 'rows', 'item-tag': 'rc-process-group' }}></div>
</div>
`;

ProcessTree.reg('rc-process-tree');

export class HostTrends extends Symbiote {
  init$ = {
    summaryText: tPortal('text.statusUnavailable'),
    hideChart: true,
  };

  _pendingHistory = null;
  _pendingSpec = null;

  renderCallback() {
    if (this._pendingHistory) {
      let history = this._pendingHistory;
      this._pendingHistory = null;
      this.updateHistory(history);
      return;
    }
    if (this._pendingSpec && this.ref.chart?.setSpec) {
      this.ref.chart.setSpec(this._pendingSpec);
      this._pendingSpec = null;
    }
  }

  /**
   * @param {Record<string, any>[]} history
   */
  updateHistory(history) {
    if (!this.isConnected) {
      this._pendingHistory = history;
      return;
    }
    let latest = history.at(-1);
    if (!latest) {
      this.$.summaryText = tPortal('text.statusUnavailable');
      this.$.hideChart = true;
      this._pendingSpec = null;
      return;
    }
    let names = { cpu: tPortal('host.cpuLoad'), ram: 'RAM', gpu: 'GPU' };
    let labels = [];
    let series = [];
    for (let [key, name] of Object.entries(names)) {
      let value = latest[key];
      labels.push(name + ' ' + (value === null ? '—' : value + '%'));
      let data = history.map(point => point[key]);
      // sn-chart coerces missing readings to zero, so omit incomplete series.
      if (data.every(Number.isFinite)) series.push({ name, data });
    }
    this.$.summaryText = labels.join(' · ');
    this.$.hideChart = !series.length;
    if (series.length) {
      let times = history.map((point, index) => {
        if (index !== 0 && index !== history.length - 1) return '';
        return new Date(point.time).toLocaleTimeString([], { hour12: false });
      });
      let spec = {
        title: tPortal('text.updatedAt', { time: new Date(latest.time).toLocaleTimeString() }),
        type: 'line',
        xAxis: { type: 'category', data: times },
        yAxis: { min: 0, label: '%' },
        series,
      };
      if (this.ref?.chart?.setSpec) {
        this.ref.chart.setSpec(spec);
        this._pendingSpec = null;
      } else {
        this._pendingSpec = spec;
      }
    }
  }
}

HostTrends.template = html`
<div ${{ textContent: 'summaryText' }}></div>
<sn-chart ref="chart" ${{ '@hidden': 'hideChart' }}></sn-chart>
`;

HostTrends.reg('rc-host-trends');

/**
 * @param {HTMLElement} target
 * @param {Record<string, any>} host
 * @param {Record<string, any>[]} instances
 * @returns {void}
 */
export function renderProcessTree(target, host, instances) {
  let view = target instanceof ProcessTree
    ? target
    : /** @type {ProcessTree | null} */ (target.querySelector('rc-process-tree'));
  if (!view) {
    view = new ProcessTree();
    target.append(view);
  }
  view.updateTree(host, instances);
}

/**
 * @param {HTMLElement} target
 * @param {string} leaseId
 * @returns {boolean}
 */
export function focusLease(target, leaseId) {
  let row = Array.from(/** @type {NodeListOf<HTMLElement>} */ (target.querySelectorAll('[data-id]'))).find(item => item.dataset.id === leaseId && item.getAttribute('role') === 'row');
  if (!row) return false;
  let details = row.querySelector('details');
  if (details) details.open = true;
  let group = /** @type {(HTMLElement & {$?: Record<string, any>}) | null} */ (row.closest('rc-process-group'));
  if (group?.$) group.$.isOpen = true;
  row.tabIndex = -1;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'center', inline: 'nearest' });
  return true;
}

/**
 * @param {HTMLElement} target
 * @param {Record<string, any>[]} history
 * @returns {void}
 */
export function renderTrends(target, history) {
  let view = target instanceof HostTrends
    ? target
    : /** @type {HostTrends | null} */ (target.querySelector('rc-host-trends'));
  if (!view) {
    view = new HostTrends();
    target.append(view);
  }
  view.updateHistory(history);
}
