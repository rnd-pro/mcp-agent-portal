import { tPortal } from '../../common/localization.js';
import { projectName } from '../../common/project-name.js';
import { agentName, latestRun } from './workflow-card-telemetry.js';
import { createInspectorFactRows } from './workflow-card-inspector-facts.js';
import {
  refusalText,
  routingText,
  usageText,
  waitingDetail,
} from './workflow-card-overview.js';

// The inspector's execution facts, grouped: where the card stands (project, parent, children, dependencies,
// waiting), its delegation tree, its routing, its context, its tokens and the work it took. The model is plain
// data (rows with optional chat, card and policy links) so it can be checked without a DOM.

// The group of each row and the order of the groups.
const ROW_GROUPS = {
  project: 'summary',
  parent: 'summary',
  children: 'summary',
  dependencies: 'summary',
  waiting: 'summary',
  queue: 'summary',
  refusals: 'summary',
  handoff: 'summary',
  orchestrator: 'delegation',
  tree: 'delegation',
  treeNodes: 'delegation',
  role: 'routing',
  model: 'routing',
  routingDecisions: 'routing',
  waitClass: 'routing',
  skills: 'context',
  revisions: 'context',
  evidence: 'context',
  independentAudit: 'context',
  usage: 'tokens',
  treeUsage: 'tokens',
  billing: 'tokens',
  time: 'work',
  attempts: 'work',
  interventions: 'work',
};
const GROUP_ORDER = [
  'summary',
  'delegation',
  'routing',
  'context',
  'tokens',
  'work',
];

function asText(value) {
  return String(value ?? '').trim();
}

// A related card: selected in place when the board holds it, else opened on Home. Its project and lane
// are its hint.
function cardLink(cardId, cardsById) {
  let card = cardsById.get(cardId);
  return {
    type: 'card',
    id: cardId,
    label: asText(card?.title) || cardId,
    hint: card ? [card.projectId ? projectName(card.projectId) : tPortal('inspector.globalProject'), card.columnId].filter(Boolean).join(' · ') : '',
  };
}

function groupRows(rows) {
  let rank = row => GROUP_ORDER.indexOf(ROW_GROUPS[row.key] ?? 'work');
  // Array sort is stable, so rows keep their model order inside each group.
  return rows
    .map(row => ({
      ...row,
      group: ROW_GROUPS[row.key] ?? 'work',
    }))
    .sort((a, b) => rank(a) - rank(b));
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
  // Related cards of another project come with the card detail; the board's own cards take precedence.
  let cardsById = new Map([
    ...(Array.isArray(card.raw?.relatedCards) ? card.raw.relatedCards : []),
    ...(Array.isArray(board?.cards) ? board.cards : []),
  ].map(item => [item.id, item]));
  let rows = [];
  let projectId = asText(card.projectId);
  rows.push({
    key: 'project',
    label: tPortal('inspector.project'),
    value: projectId ? projectName(projectId) : tPortal('inspector.globalProject'),
    title: projectId ? tPortal('inspector.projectTitle', { projectId }) : tPortal('inspector.globalProjectTitle'),
  });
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
  rows.push({
    key: 'model',
    label: tPortal('inspector.model'),
    value: route || tPortal('inspector.modelByPolicy'),
    title: tPortal('inspector.modelTitle'),
    links: [{
      type: 'policy',
      id: projectId,
      label: tPortal('inspector.openPolicy'),
    }],
  });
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
  return groupRows(rows);
}

function renderRow(row, handlers) {
  let term = document.createElement('dt');
  term.textContent = row.label;
  let detail = document.createElement('dd');
  if (row.kind) detail.dataset.kind = row.kind;
  if (row.title) detail.title = row.title;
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
    button.title = link.hint ? `${link.label} (${link.hint})` : link.label;
    button.addEventListener('click', () => handlers[link.type]?.(link.id));
    detail.append(button);
    if (link.hint) {
      let hint = document.createElement('span');
      hint.className = 'wci-link-hint';
      hint.textContent = link.hint;
      detail.append(hint);
    }
  }
  return [
    term,
    detail,
  ];
}

/**
 * Render the model as labelled groups of definition rows; links call back into the inspector.
 * @param {HTMLElement} host
 * @param {object[]} rows
 * @param {{chat: (id: string) => void, card: (id: string) => void, policy: (projectId: string) => void}} handlers by link type
 */
export function renderInspectorExecution(host, rows, handlers) {
  let groups = GROUP_ORDER
    .map(group => [group, rows.filter(row => (row.group ?? 'work') === group)])
    .filter(([, groupRowsOf]) => groupRowsOf.length);
  host.replaceChildren(...groups.flatMap(([group, groupRowsOf]) => {
    let label = document.createElement('div');
    label.className = 'wci-group-label';
    label.textContent = tPortal(`inspector.group.${group}`);
    let list = document.createElement('dl');
    list.className = 'wci-facts';
    list.append(...groupRowsOf.flatMap(row => renderRow(row, handlers)));
    return [
      label,
      list,
    ];
  }));
}
