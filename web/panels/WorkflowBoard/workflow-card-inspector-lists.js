import { tPortal } from '../../common/localization.js';
import { formatDuration, formatTokens, relativeTime } from './workflow-card-telemetry.js';
import { statusChipKind } from './workflow-card-presentation.js';
import { runReasoningEffort } from '../../../src/iso/workflow-board-overview.js';
import { effortLabel, effortParts } from '../../common/effort-text.js';
import { eventOwnerCommand } from '../../../src/iso/workflow-card-facts.js';

// The inspector's run and history lists, rebuilt from their models (workflow-card-inspector-model.js).

function text(value, fallback = '') {
  let out = String(value ?? '').trim();
  return out || fallback;
}

/**
 * A column or status id as words: `quality-audit` -> `Quality Audit`.
 * @param {string} id
 * @returns {string}
 */
export function formatColumnId(id) {
  let t = text(id);
  if (!t) return '';
  return t.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

// The values an owner command changed: `priority normal → high`.
// The card version changes with every applied command, so it is not listed as a change.
function commandChange(command) {
  let before = command.before ?? {};
  let after = command.after ?? {};
  return Object.keys(after)
    .filter(key => key !== 'version' && typeof after[key] !== 'object')
    .filter(key => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null))
    .map(key => `${key} ${before[key] ?? '-'} → ${after[key] ?? '-'}`)
    .join(', ');
}

function answeredDecision(event) {
  let effects = event.raw?.sideEffects ?? event.sideEffects ?? [];
  return effects.some(effect => effect?.type === 'return' && effect.source === 'human' && effect.resolved === true);
}

// Describe a card event for the history list. An owner command names its action and what it changed, an
// answered decision says so, a transition becomes "From → To"; everything else falls back to its label/type
// so the row is never just a bare status like "accepted".
function eventLabel(event = {}) {
  let command = eventOwnerCommand(event.raw ?? event);
  if (command) {
    let change = commandChange(command);
    return tPortal('inspector.history.ownerCommand', {
      action: tPortal(`controls.action.${command.action}`),
      change: change ? `: ${change}` : '',
    });
  }
  if (answeredDecision(event)) return tPortal('inspector.history.decisionAnswered');
  let to = formatColumnId(event.toColumnId);
  let from = formatColumnId(event.fromColumnId);
  if (to && from && to !== from) return `${from} → ${to}`;
  // Self-loop (e.g. an audit re-orchestrated within quality-audit): "X → X" is noise, so show the
  // column plus what happened instead.
  if (to) {
    let kind = text(event.eventType);
    return kind ? `${to} · ${kind}` : to;
  }
  return text(event.label || event.eventType, '—');
}

function eventTitle(event = {}) {
  let outcome = eventOwnerCommand(event.raw ?? event)?.outcome;
  return [outcome ?? event.status, event.actor, event.note].map((p) => text(p)).filter(Boolean).join(' · ');
}

/**
 * The agent passes of a card, newest first, as itemize data for `pg-wci-run-item`.
 * @param {object} card
 * @param {Array<object>} runs
 * @returns {Array<object>}
 */
export function buildInspectorRunItems(card, runs) {
  return runs.map((run) => {
    let tokens = formatTokens(run.tokens);
    let status = run.routing?.refused ? tPortal('inspector.refused') : text(run.status);
    let effort = runReasoningEffort(run);
    let meta = [
      status,
      text(run.routing?.model),
      effortLabel(effort),
      formatDuration(run),
      tokens ? tPortal('workflow.card.tokens', { tokens }) : '',
    ].filter(Boolean).join(' · ');
    return {
      kind: statusChipKind(run.status) || '',
      title: effortParts(effort).join(' · '),
      agent: text(run.leaseOwner, tPortal('inspector.unassigned')),
      meta,
      chatId: text(run.chatId) || text(card.entityRefs?.chatId),
    };
  });
}

/**
 * The card's history events, newest first, as itemize data for `pg-wci-history-item`.
 * @param {Array<object>} events
 * @returns {Array<object>}
 */
export function buildInspectorHistoryItems(events) {
  return events.map((event) => ({
    kind: statusChipKind(event.status || event.label) || '',
    label: eventLabel(event),
    title: eventTitle(event),
    actor: text(event.actor),
    time: relativeTime(event.timestamp),
  }));
}
