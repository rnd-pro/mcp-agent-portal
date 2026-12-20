import { isRecoveryRecord } from '../../../src/iso/workflow-board.js';

const METRICS = ['tokens', 'input', 'output', 'cacheRead', 'cacheWrite', 'modelCalls'];

function measured(record) {
  let usage = record?.usage;
  let values = { ...usage, tokens: record?.tokens, modelCalls: record?.modelCalls ?? usage?.modelCalls };
  return Object.fromEntries(METRICS.map(key => [
    key,
    Number.isSafeInteger(values[key]) && values[key] >= 0 ? values[key] : null,
  ]));
}

function sumKnown(parts, key) {
  if (!parts.length || parts.some(part => part[key] === null)) return null;
  return parts.reduce((sum, part) => sum + part[key], 0);
}

function isSubscription(record) {
  let route = record?.routing;
  return route?.billing === 'subscription' && !route.refused && !route.deterministic;
}

// A run's counters already contain its tasks. Shared task IDs are counted once, never by
// subtracting or apportioning a run total. Recovery rows carry references to previous runs.
/**
 * @param {{workflowRuns?: Record<string, any>, tasks?: Record<string, any>}} state
 * @returns {{rows: Record<string, any>[], totals: Record<string, any>}}
 */
export function subscriptionReport({ workflowRuns = {}, tasks = {} }) {
  let runs = new Map();
  let owners = new Map();
  for (let [key, run] of Object.entries(workflowRuns)) {
    let id = run.id || key;
    if (runs.has(id) || isRecoveryRecord({ id }) || !isSubscription(run)) continue;
    runs.set(id, { id, taskIds: new Set(run.taskIds || []), values: measured(run) });
  }
  for (let [id, task] of Object.entries(tasks)) {
    let runId = task.workflowRunId || task.workflow?.runId;
    runs.get(runId)?.taskIds.add(id);
  }
  for (let run of runs.values()) {
    for (let id of run.taskIds) owners.set(id, (owners.get(id) || 0) + 1);
  }
  let records = new Map();
  for (let id of new Set([...owners.keys(), ...Object.keys(tasks)])) {
    let task = tasks[id];
    if (!owners.has(id) && !isSubscription(task)) continue;
    let conflict = task?.routing?.billing && !isSubscription(task);
    records.set(id, { id, conflict, values: measured(conflict ? null : task) });
  }

  let parts = [];
  let individual = new Set();
  let rows = [];
  for (let run of runs.values()) {
    let ids = [...run.taskIds];
    let values = run.values;
    let conflict = ids.some(id => records.get(id).conflict);
    for (let key of METRICS) {
      if (conflict) values[key] = null;
      else values[key] ??= sumKnown(ids.map(id => records.get(id).values), key);
    }
    rows.push({ kind: 'run', id: run.id, values });
    if (ids.some(id => owners.get(id) > 1)) {
      for (let id of ids) individual.add(id);
    } else {
      parts.push(values);
    }
  }
  for (let task of records.values()) {
    if (task.conflict) {
      if (individual.has(task.id)) parts.push(task.values);
      continue;
    }
    rows.push({ kind: 'task', id: task.id, values: task.values });
    if (!owners.has(task.id) || individual.has(task.id)) parts.push(task.values);
  }
  let totals = Object.fromEntries(METRICS.map(key => [key, sumKnown(parts, key)]));
  return { rows, totals };
}
