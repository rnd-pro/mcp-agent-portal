import { tPortal } from '../../common/localization.js';
import { subscriptionWindows } from '../../services/monitoring-sources.js';
import { subscriptionReport } from './subscription-report.js';
import './monitoring-locales.js';

const WINDOW_LABELS = {
  five_hour: 'monitor.session',
  seven_day: 'monitor.weekly',
};

function number(value) {
  return value === null ? '—' : value.toLocaleString();
}

/**
 * @param {Record<string, any>|null} quota
 * @returns {Record<string, any>[]}
 */
export function quotaRows(quota) {
  let rows = [];
  for (let sample of subscriptionWindows(quota)) {
    let labelKey = WINDOW_LABELS[sample.window];
    let window = labelKey ? tPortal(labelKey) : sample.window;
    let time = new Date(sample.resetsAt).toLocaleString();
    let values = [];
    if (sample.utilization !== null) {
      values.push(sample.utilization.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 2 }));
    }
    if (sample.status === 'rejected') values.push(tPortal('workflow.load.quotaRejected', { time }));
    if (sample.units !== null) values.push(tPortal('monitor.unit', { units: number(sample.units) }));
    if (sample.status !== 'rejected') values.push(tPortal('chatEvent.detail.resetsAt') + ' ' + time);
    rows.push({ label: sample.provider + ' · ' + window, value: values.join(' · '), href: '#workflow-board' });
  }
  if (!rows.length) rows.push({ label: tPortal('workflow.load.quotaUnknown'), value: '—', href: '#workflow-board' });
  return rows;
}

/**
 * @param {Record<string, any>} state
 * @param {Record<string, any>|null} quota
 * @returns {Record<string, any>[]}
 */
export function subscriptionRows(state, quota) {
  let rows = quotaRows(quota);
  let report = subscriptionReport(state);
  if (!report.rows.length) return rows;
  let columns = [
    { key: 'scope', label: tPortal('monitor.scope'), pinned: 'left', width: 136 },
    { key: 'tokens', label: tPortal('inspector.tokens') },
    ...['input', 'output', 'cacheRead', 'cacheWrite', 'modelCalls'].map(key => ({ key, label: tPortal('monitor.' + key) })),
  ];
  let records = [{ kind: 'total', id: '', values: report.totals }, ...report.rows];
  let counters = records.map(({ kind, id, values }) => ({
    id: kind + ':' + id,
    scope: tPortal('monitor.' + kind) + ' ' + id,
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, number(value)])),
  }));
  return [...rows, {
    label: tPortal('monitor.usage'),
    table: { columns, rows: counters },
    value: tPortal('monitor.scopeNote'),
  }];
}
