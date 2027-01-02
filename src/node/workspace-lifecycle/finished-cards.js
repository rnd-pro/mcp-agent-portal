// When each card was finished, for all cards in one walk. The rule is the one the workflow board uses for the stored
// results of a card (`resultsFolderOf(id).finishedAt`), which looks through every card for each answer. Where a chain of
// cards is not clear, this one says "not finished"; it never says "finished" where the board does not.
import fs from 'node:fs/promises';
import path from 'node:path';

import { classifyWorkflowGraph, normalizeWorkflowDependsOn, normalizeWorkflowEscalationState } from '../../iso/workflow-board.js';
import { sanitizeToken } from '../card-worktree-location.js';
import { cardPauses } from '../orchestration/card-pause.js';
import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';
import { createPacer } from './sliced.js';
import { resultsFolderName } from './stored-results.js';

// Different ids can give one folder name. The board counts them as one card, so this does too.
const nameOf = cardId => resultsFolderName(sanitizeToken(cardId)).toLowerCase();

function waitsForOwner(card) {
  let escalation = card.metadata?.escalation;
  return cardPauses(card).length > 0
    || Boolean(escalation && normalizeWorkflowEscalationState(escalation).kind === 'needs_human');
}

// Each link a card has to one above it; the root of a tree names itself or none.
function linksAbove(card) {
  return [card?.parentCardId, card?.metadata?.rootCardId, card?.metadata?.countedUnder].filter(id => id && id !== card.id);
}

/**
 * When the files of a closed card are over: at its own close, or later, when a card above it last changed its column. So
 * the end of a task that held its parts, for example with a pause, starts their time and does not find it used up.
 * An own time that is not valid stays so: nothing is known of the close then.
 * @param {any} card
 * @param {Iterable<any>} above
 * @returns {number|undefined}
 */
export function finishTimeOf(card, above) {
  let at = card.metadata?.enteredColumnAt;
  if (!(Number.isFinite(at) && at > 0)) return at;
  for (let upper of above) {
    let changedAt = upper?.metadata?.enteredColumnAt;
    if (Number.isFinite(changedAt)) at = Math.max(at, changedAt);
  }
  return at;
}

/** The card and every card above it. */
function* lineOf(cardId, cards) {
  let seen = new Set([cardId]);
  for (let id of seen) {
    yield id;
    for (let above of linksAbove(cards[id])) seen.add(above);
  }
}

/**
 * The cards of each tree: a root and everything below it, by each link. A card that is named but gone is one of them.
 *
 * @param {Record<string, any>} cards
 * @param {Map<string, Set<string>>} recorded more cards above a card, also of deleted ones
 * @returns {(cardId: string) => {ids: Set<string>, hasRoot: boolean}} without a root the links go in a circle
 */
export function readTrees(cards, recorded) {
  let trees = new Map();
  let linksOf = id => [...linksAbove(cards[id]), ...(recorded.get(id) ?? [])];
  let treeOf = (id) => {
    if (!trees.has(id)) trees.set(id, new Set([id]));
    return trees.get(id);
  };
  for (let id of [...Object.keys(cards), ...recorded.keys()]) {
    for (let above of linksOf(id)) {
      let [small, large] = [treeOf(id), treeOf(above)].sort((left, right) => left.size - right.size);
      if (small === large) continue;
      for (let member of small) {
        large.add(member);
        trees.set(member, large);
      }
    }
  }
  return (cardId) => {
    let ids = trees.get(cardId) ?? new Set([cardId]);
    return {
      ids,
      hasRoot: [...ids].some(id => !linksOf(id).length),
    };
  };
}

function createTerminalTest(boards) {
  let classifiers = new Map();
  return (card) => {
    let board = boards[card.boardId];
    if (!board) return false;
    if (!classifiers.has(card.boardId)) classifiers.set(card.boardId, classifyWorkflowGraph(board));
    return classifiers.get(card.boardId).isTerminal(card.columnId);
  };
}

// The cards an open card depends on, directly or through finished ones: it may still read their files.
async function readNeeded(cards, isTerminal, pace) {
  let needed = new Set();
  let upstream = card => normalizeWorkflowDependsOn(card.dependsOn ?? card.depends_on).map(edge => edge.cardId);
  for (let card of cards) {
    if ((card.dependsOn ?? card.depends_on)?.length && !isTerminal(card)) for (let id of upstream(card)) needed.add(id);
    await pace();
  }
  let byId = new Map(cards.map(card => [card.id, card]));
  for (let id of needed) {
    let card = byId.get(id);
    if (card) for (let next of upstream(card)) needed.add(next);
    await pace();
  }
  return needed;
}

const realPath = dir => fs.realpath(dir).catch(() => path.resolve(dir));

// Every folder that holds the base repository of a card's copy.
async function readBaseFolders(cards) {
  let roots = new Set(cards.filter(card => card.metadata?.worktree?.path).map(card => card.metadata.worktree.repoRoot).filter(Boolean));
  let folders = new Set();
  for (let root of roots) {
    for (let dir = await realPath(root); !folders.has(dir); dir = path.dirname(dir)) folders.add(dir);
  }
  return folders;
}

/**
 * @param {{get: (path: string) => any}} stateGraph
 * @param {() => number} [now]
 * @returns {Promise<(cardId: string) => number|null>} when a card was closed or deleted; null while it is open, held or
 *   running, or unknown
 */
export async function readFinishTimes(stateGraph, now = Date.now) {
  let pace = createPacer();
  let byId = stateGraph.get('workflowCards') ?? {};
  let cards = Object.values(byId);
  let isTerminal = createTerminalTest(stateGraph.get('workflowBoards') ?? {});
  let running = new Set();
  let deleted = [];
  for (let run of Object.values(stateGraph.get('workflowRuns') ?? {})) {
    if (RUNNING_RUN_STATUSES.has(run.status)) running.add(run.cardId);
    if (!byId[run.cardId]) deleted.push(run);
    await pace();
  }
  let needed = await readNeeded(cards, isTerminal, pace);
  let baseFolders = await readBaseFolders(cards);
  let waiting = new Set();
  for (let card of cards) {
    if (waitsForOwner(card)) waiting.add(card.id);
    await pace();
  }
  let limit = now();
  /** @type {Map<string, number|null>} */
  let times = new Map();
  let note = (cardId, at) => {
    let name = nameOf(cardId);
    let known = times.get(name);
    let isTime = Number.isFinite(at) && at > 0 && at <= limit;
    times.set(name, !isTime || known === null ? null : Math.max(at, known ?? 0));
  };
  let isOver = async (card) => {
    if (!isTerminal(card) || running.has(card.id)) return false;
    for (let id of lineOf(card.id, byId)) if (waiting.has(id) || needed.has(id)) return false;
    let copy = card.metadata?.worktree?.path;
    return !copy || !baseFolders.has(await realPath(copy));
  };
  for (let card of cards) {
    note(card.id, await isOver(card) ? finishTimeOf(card, [...lineOf(card.id, byId)].map(id => byId[id])) : null);
    await pace();
  }
  for (let run of deleted) note(run.cardId, run.deletedCard?.deletedAt);
  return cardId => times.get(nameOf(cardId)) ?? null;
}
