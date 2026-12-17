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

function listItem(className, kind) {
  let item = document.createElement('li');
  item.className = className;
  if (kind) item.dataset.kind = kind;
  return item;
}

function span(className, value = '') {
  let element = document.createElement('span');
  element.className = className;
  element.textContent = value;
  return element;
}

function dot(className) {
  let element = span(className);
  element.setAttribute('aria-hidden', 'true');
  return element;
}

/**
 * The agent passes of a card, newest first, each with its own chat link.
 * @param {HTMLElement} list
 * @param {object} card
 * @param {Array<object>} runs
 * @param {(chatId: string) => void} onOpenChat
 */
export function renderInspectorRuns(list, card, runs, onOpenChat) {
  list.replaceChildren();
  for (let run of runs) {
    let item = listItem('wci-run-item', statusChipKind(run.status));
    let tokens = formatTokens(run.tokens);
    let status = run.routing?.refused ? tPortal('inspector.refused') : text(run.status);
    let effort = runReasoningEffort(run);
    let meta = [status, text(run.routing?.model), effortLabel(effort), formatDuration(run), tokens ? tPortal('workflow.card.tokens', { tokens }) : '']
      .filter(Boolean)
      .join(' · ');
    item.append(dot('wci-run-dot'), span('wci-run-agent', text(run.leaseOwner, tPortal('inspector.unassigned'))), span('wci-run-meta', meta));
    item.title = effortParts(effort).join(' · ');

    let chatId = text(run.chatId) || text(card.entityRefs?.chatId);
    if (chatId) {
      let chatBtn = document.createElement('button');
      chatBtn.type = 'button';
      chatBtn.className = 'wci-run-chat';
      chatBtn.textContent = '↗';
      chatBtn.title = tPortal('inspector.openChat');
      chatBtn.setAttribute('aria-label', tPortal('inspector.openChat'));
      chatBtn.addEventListener('click', () => onOpenChat(chatId));
      item.append(chatBtn);
    }
    list.append(item);
  }
}

/**
 * The card's history events, newest first.
 * @param {HTMLElement} list
 * @param {Array<object>} events
 */
export function renderInspectorHistory(list, events) {
  list.replaceChildren();
  for (let event of events) {
    let item = listItem('wci-history-item', statusChipKind(event.status || event.label));
    let label = span('wci-history-label', eventLabel(event));
    let title = eventTitle(event);
    if (title) label.title = title;
    item.append(dot('wci-history-dot'), label, span('wci-history-actor', text(event.actor)), span('wci-history-time', relativeTime(event.timestamp)));
    list.append(item);
  }
}
