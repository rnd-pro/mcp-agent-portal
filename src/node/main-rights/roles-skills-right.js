import { classifyWorkflowGraph, isDiscussionCard } from '../../iso/workflow-board.js';
import { isInternalOperationCard } from '../../iso/workflow-board-overview.js';
import { derivePrincipal } from '../server/principal.js';
import { normalizeSkillSelections } from '../team-memory/skill-assignment.js';
import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';
import { RightRefusal, storedRecord } from './rights.js';

// The stages whose runs take skills from the card. The audit stage stays with the board, the release tail runs no agent.
const SKILL_STAGES = new Set(['classify', 'scope', 'orchestrate', 'execute']);
const ITEMS_LIMIT = 20;
const TEXT_LIMIT = 500;

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isText(value) {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= TEXT_LIMIT;
}

/**
 * An open project card without a running run, as stored now.
 * @param {any} sg state graph
 * @param {unknown} cardId
 * @returns {{card: any, board: any}}
 */
function openCard(sg, cardId) {
  let card = storedRecord(sg, 'workflowCards', cardId);
  if (!card || isInternalOperationCard(card) || isDiscussionCard(card)) throw new RightRefusal('unknown_card', 'No work card with this id');
  if (card.metadata?.mainRequest === true) throw new RightRefusal('own_card', 'The cards of MAIN itself are not open to this right');
  let board = storedRecord(sg, 'workflowBoards', card.boardId);
  if (!board || classifyWorkflowGraph(board).isTerminal(card.columnId)) throw new RightRefusal('card_closed', 'The card is closed');
  let runs = Object.values(sg.get('workflowRuns') ?? {});
  if (runs.some(run => run.cardId === cardId && RUNNING_RUN_STATUSES.has(run.status))) {
    throw new RightRefusal('active_run', 'The card has an active run; try again when it is over');
  }
  return { card, board };
}

/** The value of the one field a change is about. */
function fieldOf(card, { columnId }) {
  if (columnId) return card.metadata?.skillSelections?.[columnId] ?? [];
  let role = card.metadata?.roleChoice?.execute;
  return role ? { agent: role.agent, reason: role.reason } : null;
}

function assertSkills(board, { columnId, items }) {
  let column = board.columns.find(entry => entry.id === columnId);
  if (!column || !SKILL_STAGES.has(column.automation?.action)) {
    throw new RightRefusal('stage_not_open', 'The skills of this stage are not open to MAIN');
  }
  if (!Array.isArray(items) || items.length > ITEMS_LIMIT || !items.every(isText)) {
    throw new RightRefusal('invalid_value', `items is a list of up to ${ITEMS_LIMIT} texts "name: reason"`);
  }
}

function assertRole(card, { agent, reason }) {
  if (!isText(agent) || !isText(reason)) throw new RightRefusal('invalid_value', 'agent and reason are short texts');
  if (card.metadata?.modelChoice?.execute) {
    throw new RightRefusal('model_choice', 'The card holds a model choice, which a new role could change');
  }
  if (!fieldOf(card, {})) {
    throw new RightRefusal('no_previous_role', 'The card has no executor role yet, and a first choice could not be undone');
  }
}

function patchOf({ columnId }, value) {
  return columnId
    ? { skillSelections: { [columnId]: value } }
    : { metadata: { roleChoice: { execute: value } } };
}

async function write({ caller, runtime }, change, value, expectedVersion) {
  let service = await runtime.boardService();
  let args = { cardId: change.cardId, patch: patchOf(change, value), expectedVersion };
  await service.assertKnownExecuteRole(args);
  let result = await service.updateWorkItem(args, {
    caller,
    principal: derivePrincipal({ channel: 'mcp', verifiedSlug: caller.name }),
  });
  if (result?.ok !== true) {
    throw new RightRefusal('board_refused', result?.failures?.[0]?.reason ?? 'The board refused the change');
  }
}

/** @type {import('./main-rights-service.js').RightHandler} */
export const rolesSkillsRight = {
  preview({ sg }, args) {
    let { cardId, columnId, items, agent, reason } = args;
    let shape = Object.keys(args).sort().join();
    if (!['cardId,columnId,items', 'agent,cardId,reason'].includes(shape)) {
      throw new RightRefusal('invalid_shape', 'Send cardId, columnId and items, or cardId, agent and reason');
    }
    let { card, board } = openCard(sg, cardId);
    let skills = Object.hasOwn(args, 'columnId');
    if (skills) assertSkills(board, { columnId, items });
    else assertRole(card, { agent, reason });
    let change = { cardId, ...(skills ? { columnId } : {}), version: card.version };
    let before = fieldOf(card, change);
    let after = skills ? normalizeSkillSelections({ [columnId]: items })[columnId] : { agent: agent.trim(), reason: reason.trim() };
    if (same(before, after)) throw new RightRefusal('no_change', 'The card already has this value; nothing to change');
    return { target: `card:${cardId}.${skills ? 'skills' : 'role'}`, change, before, after };
  },

  async apply(deps, { change, after }, { announce }) {
    let { card } = openCard(deps.sg, change.cardId);
    if (card.version !== change.version) throw new RightRefusal('changed_since', 'The card changed after the preview; preview again');
    announce();
    await write(deps, change, after, change.version);
  },

  holds({ sg }, { change, after }) {
    let card = storedRecord(sg, 'workflowCards', change.cardId);
    return Boolean(card) && same(fieldOf(card, change), after);
  },

  async undo(deps, record, { announce }) {
    let { change, before } = record;
    let { card } = openCard(deps.sg, change.cardId);
    if (!rolesSkillsRight.holds(deps, record)) {
      throw new RightRefusal('changed_since', 'This field of the card changed after this change; undo is refused');
    }
    announce();
    await write(deps, change, before, card.version);
  },
};
