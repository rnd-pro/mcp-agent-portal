// Saved conversations of finished cards, packed by the reconcile pass. The state decides: every record that names a
// session must belong to a card that is finished. A record nobody can place keeps the conversation as it is.
import { canPackConversations, conversationFolders, listConversations, packConversation } from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { sanitizeToken } from '../card-worktree-location.js';
import { MAIN_SCOPE } from '../orchestration/checkpoint-fold.js';
import { taskHistory } from '../orchestration/task-history.js';
import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';
import { resultsFolderName } from './stored-results.js';

const REST_MS = 24 * 60 * 60 * 1000;
// A pass begins no further conversation after this time; the next pass goes on.
const PASS_MS = 60_000;
const SCAN_SLICE_MS = 5;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

/**
 * @typedef {object} ConversationDeps
 * @property {any} stateGraph
 * @property {(cardId: string) => number|null} finishedAt when a card was closed or deleted; null while it is open,
 *   held or unknown
 * @property {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Folders} [folders]
 * @property {() => number} [now]
 */

/** Why a conversation stays: a record that names it is in use, or its cards are not known. */
class Kept extends Error {}

function mentionedIds(value, ids) {
  if (typeof value === 'string') {
    for (let [id] of value.matchAll(UUID)) ids.add(id.toLowerCase());
  } else if (value && typeof value === 'object') {
    for (let [key, item] of Object.entries(value)) {
      mentionedIds(key, ids);
      mentionedIds(item, ids);
    }
  }
}

/**
 * Where the state names each session: the path of the record.
 *
 * @param {any} stateGraph
 * @param {Set<string>} sessions
 * @returns {Promise<Map<string, string[]>>}
 */
async function findMentions(stateGraph, sessions) {
  let mentions = new Map([...sessions].map(id => [id, []]));
  let sliceEnd = performance.now() + SCAN_SLICE_MS;
  for (let [collection, records] of Object.entries(stateGraph.get(''))) {
    if (!records || typeof records !== 'object') continue;
    for (let [key, record] of Object.entries(records)) {
      let ids = new Set();
      mentionedIds(key, ids);
      mentionedIds(record, ids);
      for (let id of ids) mentions.get(id)?.push(`${collection}/${key}`);
      if (performance.now() < sliceEnd) continue;
      await new Promise(resolve => setImmediate(resolve));
      sliceEnd = performance.now() + SCAN_SLICE_MS;
    }
  }
  return mentions;
}

/**
 * The cards behind one record of the state, by its collection. Each throws `Kept` when the record is in use or its cards
 * are not known.
 *
 * @param {any} stateGraph
 */
function createOwners(stateGraph) {
  let history = taskHistory(stateGraph);
  let cards = () => Object.values(stateGraph.get('workflowCards') ?? {});

  function ofRun(run) {
    if (RUNNING_RUN_STATUSES.has(run.status)) throw new Kept('a run is active');
    if (run.projectOrchestrator) return [run.cardId, ...ofOrchestrator(run.projectOrchestrator)];
    return [run.cardId];
  }

  // The session of an orchestrator serves all its cards, also those it has not seen yet.
  function ofOrchestrator(key) {
    if (key === MAIN_SCOPE) return cards().map(card => card.id);
    let record = stateGraph.get(`projectOrchestrators/${key}`);
    if (!record) throw new Kept('the project of an orchestrator is unknown');
    let runs = Object.values(stateGraph.get('workflowRuns') ?? {}).filter(run => run.projectOrchestrator === key);
    let ofProject = cards().filter(card => record.projectId && card.projectId === record.projectId);
    return [...runs.map(run => run.cardId), ...ofProject.map(card => card.id)];
  }

  function ofChat(chat, id) {
    if (!chat.archivedAt || chat.pendingTaskId) throw new Kept('a chat is open');
    return [history.cardOf({
      ...chat,
      id,
    })];
  }

  function ofTask(task, id, seen = new Set()) {
    if (task.status === 'running' || seen.has(id)) throw new Kept('a task is active');
    seen.add(id);
    let run = history.byTask.get(id);
    if (run) return ofRun(stateGraph.get(`workflowRuns/${run.id}`) ?? run);
    let cardId = task.workflowCardId ?? task.workItemId;
    if (cardId) return [cardId];
    let parentId = task.delegatedBy ?? task.parentId;
    let parent = parentId && stateGraph.get(`tasks/${parentId}`);
    if (parent) return ofTask(parent, parentId, seen);
    let chatId = task.chatId ?? task.chat_id;
    let chat = chatId && stateGraph.get(`chats/${chatId}`);
    return chat ? ofChat(chat, chatId) : [];
  }

  let byCollection = {
    workflowCards: (card, id) => [id],
    workflowLeases: (lease, id) => [id],
    workflowRuns: ofRun,
    projectOrchestrators: (record, id) => ofOrchestrator(id),
    orchestrationMain: () => ofOrchestrator(MAIN_SCOPE),
    chats: ofChat,
    tasks: ofTask,
  };

  return function ownersOf(path) {
    let [collection, id] = path.split(/\/(.*)/s);
    let record = stateGraph.get(collection)?.[id];
    if (record === undefined) return [];
    let owners = byCollection[collection]?.(record, id) ?? [record?.cardId];
    if (!owners.length || !owners.every(Boolean)) throw new Kept(`its card is unknown (${collection})`);
    return owners;
  };
}

/**
 * Whether the state lets a conversation go: it is named, each record belongs to finished cards, and the last of them was
 * finished a day ago.
 *
 * @param {string[]} paths
 * @param {(path: string) => string[]} ownersOf
 * @param {(cardId: string) => number|null} finishedAt
 * @param {number} now
 * @returns {boolean}
 */
function isFinished(paths, ownersOf, finishedAt, now) {
  try {
    let owners = new Set(paths.flatMap(ownersOf));
    return owners.size > 0 && [...owners].every((cardId) => {
      let at = finishedAt(cardId);
      return at !== null && now - at >= REST_MS;
    });
  } catch (error) {
    if (error instanceof Kept) return false;
    throw error;
  }
}

function remembered(read) {
  let known = new Map();
  return (key) => {
    if (!known.has(key)) known.set(key, read(key));
    return known.get(key);
  };
}

/**
 * The finish time of a card by its id, from the rule that also decides about its stored results.
 *
 * @param {any} stateGraph
 * @param {((cardId: string) => import('./stored-results.js').ResultsFolder|null)|undefined} resultsFolderOf
 * @returns {(cardId: string) => number|null}
 */
export function cardFinishedAt(stateGraph, resultsFolderOf) {
  let rule = null;
  return (cardId) => {
    // The rule is the same for all cards; the folder of any card that exists carries it.
    let anyCard = Object.keys(stateGraph.get('workflowCards') ?? {})[0];
    rule ??= anyCard ? resultsFolderOf?.(anyCard)?.finishedAt : null;
    return rule?.(resultsFolderName(sanitizeToken(cardId))) ?? null;
  };
}

/**
 * Packs the saved conversations of finished cards, one after the other.
 *
 * @param {ConversationDeps} deps
 * @returns {Promise<{packed: string[], failed: {sessionId: string, error: string}[]}>}
 */
export async function archiveFinishedConversations({ stateGraph, finishedAt, folders = conversationFolders(), now = Date.now }) {
  let result = {
    packed: [],
    failed: [],
  };
  if (!canPackConversations()) return result;
  let start = now();
  let rested = (await listConversations(folders.projects)).filter(({ mtimeMs }) => start - mtimeMs >= REST_MS);
  if (!rested.length) return result;
  let mentions = await findMentions(stateGraph, new Set(rested.map(({ sessionId }) => sessionId.toLowerCase())));
  let ownersOf = remembered(createOwners(stateGraph));
  let finished = remembered(finishedAt);
  let pathsOf = ({ sessionId }) => mentions.get(sessionId.toLowerCase());
  for (let conversation of rested) {
    if (now() - start >= PASS_MS) break;
    // Each answer reads the board, so the Portal gets its turn between two.
    await new Promise(resolve => setImmediate(resolve));
    if (!isFinished(pathsOf(conversation), ownersOf, finished, start)) continue;
    // Packing takes time, so the owners are asked again directly before the original goes.
    let mayRemove = () => isFinished(pathsOf(conversation), createOwners(stateGraph), finishedAt, now());
    try {
      if ((await packConversation(folders, conversation, mayRemove)).packed) result.packed.push(conversation.sessionId);
    } catch (error) {
      result.failed.push({
        sessionId: conversation.sessionId,
        error: error.message,
      });
    }
  }
  return result;
}
