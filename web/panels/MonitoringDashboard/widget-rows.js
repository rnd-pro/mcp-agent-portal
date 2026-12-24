import { tPortal } from '../../common/localization.js';
import { approvalPending } from '../../common/workflow-approval.js';
import { isInternalOperationCard } from '../../../src/iso/workflow-board-overview.js';
import { taskDisplayStatus } from '../../../src/iso/workflow-card-facts.js';
import { subscriptionRows } from './subscription-rows.js';
import { latestRun } from '../WorkflowBoard/workflow-card-telemetry.js';
import { formatBytes } from '../RuntimeControl/workspaces-view.js';
import { orchestrationLink } from '../RuntimeControl/host-monitor.js';

export const STATE_KEYS = {
  subscription: ['workflowRuns', 'tasks'],
  approvals: ['workflowCards', 'workflowBoards'],
  projects: ['workflowCards', 'workflowBoards', 'projects'],
  issues: ['tasks', 'workflowRuns', 'workflowCards', 'workflowBoards'],
  agents: ['tasks', 'chats'],
  tasks: ['tasks', 'workflowCards'],
};

const ACTIVE = new Set(['running', 'queued', 'waiting', 'starting', 'recovering']);
const ISSUE = new Set(['error', 'failed', 'stale', 'lost', 'blocked', 'needs_resume', 'recovery_detected']);

function statusLabel(status) {
  if (status === 'running' || status === 'queued') return tPortal('workflow.status.' + status);
  if (status === 'waiting' || status === 'error' || status === 'failed') return tPortal('chatEvent.status.' + status);
  if (status === 'starting') return tPortal('chatEvent.status.started');
  if (status === 'recovery_detected') return tPortal('workflow.flag.needs_resume');
  return tPortal('workflow.flag.' + status);
}

function columnOf(card, boards) {
  return boards?.[card.boardId]?.columns?.find(item => item.id === card.columnId);
}

function cardLink(card) {
  let params = new URLSearchParams({ card: card.id });
  if (card.projectId) params.set('project', card.projectId);
  return '#workflow-board?' + params;
}

/** @param {{tasks?: Record<string, any>, workflowCards?: Record<string, any>}} state */
function taskRows({ tasks, workflowCards }, host, issues) {
  let rows = [];
  if (host && !issues) {
    let queue = host.waiting || [];
    let heavy = queue.filter(item => item.light === false);
    rows.push({ label: tPortal('monitor.heavy'), value: heavy.length, href: '#runtime' });
    for (let lease of queue) {
      rows.push({
        label: lease.label || lease.profile,
        value: lease.wait?.reason ? tPortal('host.reason.' + lease.wait.reason) : tPortal('text.queued'),
        href: orchestrationLink('lease', lease.leaseId),
      });
    }
  }
  for (let [id, task] of Object.entries(tasks || {})) {
    if (!(issues ? ISSUE : ACTIVE).has(task.status)) continue;
    let card = workflowCards?.[task.workflowCardId];
    rows.push({
      label: card?.title || task.slug || id,
      value: statusLabel(task.status),
      href: orchestrationLink('task', id),
    });
  }
  return rows;
}

function issueRows(state) {
  let rows = taskRows(state, null, true);
  let runs = new Map();
  for (let run of Object.values(state.workflowRuns || {})) {
    if (!runs.has(run.cardId)) runs.set(run.cardId, []);
    runs.get(run.cardId).push(run);
  }
  for (let card of Object.values(state.workflowCards || {})) {
    if (isInternalOperationCard(card) || card.lifecycle === 'completed') continue;
    if (columnOf(card, state.workflowBoards)?.automation?.action === 'close') continue;
    let status = card.recoveryFlags?.find(flag => ISSUE.has(flag));
    if (!status && ISSUE.has(card.lifecycle)) status = card.lifecycle;
    if (!status) status = latestRun({ runs: runs.get(card.id) })?.status;
    if (ISSUE.has(status)) {
      rows.push({ label: card.title || card.id, value: statusLabel(status), href: cardLink(card) });
    }
  }
  return rows;
}

/** @param {{tasks?: Record<string, any>, chats?: Record<string, any>}} state */
function agentRows({ tasks, chats }, host) {
  let rows = [];
  if (host?.agents) {
    rows.push({ label: tPortal('monitor.slots'), value: host.agents.slots, href: '#runtime' });
    rows.push({ label: tPortal('text.queued'), value: host.agents.waiters, href: '#runtime' });
  }
  let outcomes = new Map();
  for (let [id, task] of Object.entries(tasks || {})) {
    let chat = chats?.[task.chatId];
    let model = task.model || task.routing?.model;
    if (ACTIVE.has(task.status)) {
      rows.push({
        label: task.agentSlug || task.slug || chat?.agent || id,
        value: model || chat?.model || '—',
        href: orchestrationLink('task', id),
      });
    }
    let status = taskDisplayStatus(task);
    if (!model || !['done', 'error', 'failed'].includes(status)) continue;
    let counts = outcomes.get(model) || { done: 0, errors: 0 };
    counts[status === 'done' ? 'done' : 'errors']++;
    outcomes.set(model, counts);
  }
  for (let [model, counts] of outcomes) {
    rows.push({ label: model, value: tPortal('monitor.outcomes', counts), href: '#orchestration' });
  }
  return rows;
}

function boardRows(state, approvals) {
  let { workflowCards, workflowBoards, projects } = state;
  let rows = [];
  let totals = new Map();
  for (let card of Object.values(workflowCards || {})) {
    let column = columnOf(card, workflowBoards);
    if (approvals) {
      if (!approvalPending(card, column)) continue;
      rows.push({
        label: card.title || card.id,
        value: column?.title || tPortal('monitor.approvals'),
        href: cardLink(card),
      });
      continue;
    }
    if (!card.projectId || isInternalOperationCard(card)) continue;
    let counts = totals.get(card.projectId) || { done: 0, total: 0 };
    counts.total++;
    if (column?.automation?.action === 'close' || card.lifecycle === 'completed') counts.done++;
    totals.set(card.projectId, counts);
  }
  for (let [id, counts] of totals) {
    rows.push({
      label: projects?.[id]?.name || id,
      value: tPortal('monitor.completed', counts),
      href: '#workflow-board?' + new URLSearchParams({ project: id }),
    });
  }
  return rows;
}

/**
 * @param {string} key
 * @param {Record<string, any>} state
 * @param {Record<string, any>} host
 * @param {Record<string, any>} data
 * @returns {Record<string, any>[]}
 */
export function widgetRows(key, state, host, data) {
  switch (key) {
    case 'agents': return agentRows(state, host);
    case 'tasks': return taskRows(state, host, false);
    case 'approvals': return boardRows(state, true);
    case 'projects': return boardRows(state, false);
    case 'issues': return issueRows(state);
    case 'subscription': return subscriptionRows(state, data?.quota);
    case 'workspace': {
      let usage = data?.usage;
      if (!usage || !Array.isArray(data.items)) return [{ label: tPortal('text.statusUnavailable') }];
      return [
        { label: tPortal('workspaces.used'), value: formatBytes(usage.usedBytes) },
        { label: tPortal('workspaces.reclaimable'), value: formatBytes(usage.reclaimableBytes) },
        { label: tPortal('workspaces.limit'), value: usage.diskLimitBytes ? formatBytes(usage.diskLimitBytes) : tPortal('workspaces.noLimit') },
        { label: tPortal('workspaces.count', { count: data.items.length }), href: '#runtime' },
      ];
    }
    default: return [];
  }
}
