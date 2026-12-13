import { tPortal } from '../../common/localization.js';
import { agentName, latestRun } from './workflow-card-telemetry.js';
import { createInspectorFactRows } from './workflow-card-inspector-facts.js';
import {
  refusalText,
  routingText,
  usageText,
  waitingDetail,
} from './workflow-card-overview.js';

// The inspector's execution facts: hierarchy (project orchestrator, parent, children), role, routed
// model, tokens with sub-agents, waiting reason, queue place, dependencies and routing refusals. The
// model is plain data (rows with optional chat/card links) so it can be checked without a DOM.

function asText(value) {
  return String(value ?? '').trim();
}

function cardLink(cardId, cardsById) {
  let card = cardsById.get(cardId);
  return {
    type: 'card',
    id: cardId,
    label: asText(card?.title) || cardId,
  };
}

function dependencyCardId(dep) {
  return asText(typeof dep === 'string' ? dep : dep?.cardId);
}

/**
 * @param {object} card normalized (hydrated) card
 * @param {object|null} board normalized board (its cards resolve related titles)
 * @returns {{key: string, label: string, value?: string, kind?: string, links?: object[]}[]}
 */
export function createInspectorExecutionModel(card = {}, board = null) {
  let cardsById = new Map((Array.isArray(board?.cards) ? board.cards : []).map(item => [item.id, item]));
  let rows = [];
  let orchestrator = card.orchestrator;
  if (orchestrator?.chatId) {
    rows.push({
      key: 'orchestrator',
      label: tPortal('inspector.orchestrator'),
      value: tPortal('inspector.orchestratorTurns', { count: orchestrator.turns ?? 0 }),
      links: [{
        type: 'chat',
        id: orchestrator.chatId,
        label: tPortal('inspector.openChat'),
      }],
    });
  }
  let parentId = asText(card.parentCardId);
  if (parentId) {
    rows.push({
      key: 'parent',
      label: tPortal('inspector.parent'),
      links: [cardLink(parentId, cardsById)],
    });
  }
  let childIds = Array.isArray(card.childCardIds) ? card.childCardIds : [];
  if (childIds.length) {
    rows.push({
      key: 'children',
      label: tPortal('inspector.children'),
      links: childIds.map(id => cardLink(id, cardsById)),
    });
  }
  let role = asText(card.routing?.role) || agentName(card, latestRun(card));
  if (role) {
    rows.push({
      key: 'role',
      label: tPortal('inspector.role'),
      value: role,
    });
  }
  let route = routingText(card.routing);
  if (route) {
    rows.push({
      key: 'model',
      label: tPortal('inspector.model'),
      value: route,
    });
  }
  let usage = usageText(card.usage);
  if (usage) {
    rows.push({
      key: 'usage',
      label: tPortal('inspector.tokens'),
      value: usage,
    });
  }
  let waiting = waitingDetail(card.waiting);
  if (waiting) {
    rows.push({
      key: 'waiting',
      label: tPortal('inspector.waiting'),
      value: waiting,
      kind: card.waiting.reason === 'human' ? 'warning' : 'state',
    });
  }
  let position = Number(card.queue?.position);
  if (position > 0) {
    rows.push({
      key: 'queue',
      label: tPortal('inspector.queue'),
      value: tPortal('inspector.queuePosition', {
        position,
        priority: asText(card.queue.priority) || '-',
      }),
    });
  }
  let upstream = (Array.isArray(card.raw?.dependsOn) ? card.raw.dependsOn : [])
    .map(dependencyCardId)
    .filter(Boolean);
  if (upstream.length) {
    rows.push({
      key: 'dependencies',
      label: tPortal('inspector.dependencies'),
      links: upstream.map(id => cardLink(id, cardsById)),
    });
  }
  let refusals = Array.isArray(card.refusals) ? card.refusals : [];
  if (refusals.length) {
    rows.push({
      key: 'refusals',
      label: tPortal('inspector.refusals'),
      value: refusals.map(refusalText).filter(Boolean).join('\n'),
      kind: 'error',
    });
  }
  rows.push(...createInspectorFactRows(card, board));
  return rows;
}

/**
 * Render the model as definition rows; links call back into the inspector.
 * @param {HTMLElement} host
 * @param {object[]} rows
 * @param {{onOpenChat: (id: string) => void, onSelectCard: (id: string) => void}} handlers
 */
export function renderInspectorExecution(host, rows, { onOpenChat, onSelectCard }) {
  host.replaceChildren(...rows.flatMap((row) => {
    let term = document.createElement('dt');
    term.textContent = row.label;
    let detail = document.createElement('dd');
    if (row.kind) detail.dataset.kind = row.kind;
    if (row.value) {
      let value = document.createElement('span');
      value.textContent = row.value;
      detail.append(value);
    }
    for (let link of row.links ?? []) {
      let button = document.createElement('button');
      button.type = 'button';
      button.className = 'wci-chat-btn';
      button.textContent = link.label;
      button.title = link.id;
      button.addEventListener('click', () => (link.type === 'chat' ? onOpenChat(link.id) : onSelectCard(link.id)));
      detail.append(button);
    }
    return [term, detail];
  }));
}
