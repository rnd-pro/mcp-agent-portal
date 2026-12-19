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

function element(tag, text = '') {
  let node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function linkCell(kind, id) {
  let cell = element('td');
  if (id) {
    let link = element('a', id);
    link.href = orchestrationLink(kind, id);
    cell.append(link);
  } else {
    cell.textContent = '—';
  }
  return cell;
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

function tableRow(row) {
  let tr = element('tr');
  tr.append(
    element('td', row.name || '—'),
    element('td', row.status || '—'),
    linkCell('task', row.taskId),
    linkCell('agent', row.agentId),
    element('td', row.pid ?? '—'),
    element('td', row.descendants ?? '—'),
    element('td', row.project || '—'),
  );
  return tr;
}

// Native table cells keep real, keyboard-accessible links. Only declared ownership is nested.
/**
 * @param {HTMLElement & {treeSignature?: string}} target
 * @param {Record<string, any>} host
 * @param {Record<string, any>[]} instances
 * @returns {void}
 */
export function renderProcessTree(target, host, instances) {
  let rows = treeRows(host, instances);
  let signature = JSON.stringify(rows);
  if (target.treeSignature === signature) return;
  target.treeSignature = signature;
  let opened = new Set(Array.from(/** @type {NodeListOf<HTMLDetailsElement>} */ (target.querySelectorAll('details[open]')), item => item.dataset.id));
  let table = element('table');
  table.className = 'rtc-tree';
  table.addEventListener('focusin', event => {
    let link = event.target;
    if (link.localName !== 'a') return;
    let status = link.closest('tr').cells[1];
    let covered = status.getBoundingClientRect().right - link.parentElement.getBoundingClientRect().left;
    if (covered > 0) target.scrollLeft -= Math.ceil(covered);
  });
  let head = table.createTHead().insertRow();
  for (let key of ['monitor.operation', 'text.status', 'monitor.task', 'inspector.agent', 'PID', 'monitor.children', 'text.project']) {
    let th = element('th', key === 'PID' ? key : tPortal(key));
    th.scope = 'col';
    head.append(th);
  }
  for (let row of rows) {
    let body = table.createTBody();
    let parent = tableRow(row);
    parent.dataset.id = row.id;
    body.append(parent);
    if (!row.children.length) continue;
    let toggle = element('details');
    toggle.dataset.id = row.id;
    toggle.open = opened.has(row.id);
    toggle.append(element('summary', row.name));
    parent.cells[0].replaceChildren(toggle);
    for (let child of row.children) body.append(tableRow(child));
  }
  target.replaceChildren(rows.length ? table : element('span', tPortal('monitor.empty')));
}

/**
 * @param {HTMLElement} target
 * @param {string} leaseId
 * @returns {boolean}
 */
export function focusLease(target, leaseId) {
  let row = Array.from(/** @type {NodeListOf<HTMLTableRowElement>} */ (target.querySelectorAll('tr[data-id]'))).find(item => item.dataset.id === leaseId);
  if (!row) return false;
  let details = row.querySelector('details');
  if (details) details.open = true;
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
  let latest = history.at(-1);
  if (!latest) {
    target.textContent = tPortal('text.statusUnavailable');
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
  let chart = target.querySelector('sn-chart') || element('sn-chart');
  let summary = target.querySelector('div') || element('div');
  if (!summary.parentNode) target.replaceChildren(summary, chart);
  summary.textContent = labels.join(' · ');
  chart.hidden = !series.length;
  if (series.length) {
    let times = history.map((point, index) => {
      if (index !== 0 && index !== history.length - 1) return '';
      return new Date(point.time).toLocaleTimeString([], { hour12: false });
    });
    chart.setSpec({
      title: tPortal('text.updatedAt', { time: new Date(latest.time).toLocaleTimeString() }),
      type: 'line',
      xAxis: { type: 'category', data: times },
      yAxis: { min: 0, label: '%' },
      series,
    });
  }
}
