// Saved conversations of finished cards, packed by the reconcile pass. The state decides: every record that names a
// session must belong to a card that is finished. A record nobody can place keeps the conversation as it is.
import {
  canPackConversations, conversationFolders, listConversations, listLeftovers,
} from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { MAIN_SCOPE } from '../orchestration/checkpoint-fold.js';
import { taskHistory } from '../orchestration/task-history.js';
import { packingRefusal } from './conversation-host.js';
import { startPacker } from './conversation-packer-process.js';
import { readFinishTimes } from './finished-cards.js';
import { createPacer } from './sliced.js';

const REST_MS = 24 * 60 * 60 * 1000;
// A pass begins no further conversation after this time; the next pass goes on.
const PASS_MS = 60_000;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const FINAL_TASK_STATUSES = new Set(['done', 'completed', 'error', 'failed', 'cancelled', 'stopped']);
// The last two are notes about an interruption, not runs.
const FINAL_RUN_STATUSES = new Set(['completed', 'error', 'failed', 'cancelled', 'stopped', 'recovery_detected', 'clear']);
// After a change of these the owners and finish times have to be read again.
const BOARD_PATH = /^(?:workflowCards|workflowRuns|workflowBoards|projectOrchestrators)(?:\/|$)/;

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
 * Where the state names each session.
 *
 * @param {any} stateGraph
 * @param {Set<string>} sessions
 * @returns {Promise<Map<string, [collection: string, id: string|null][]>>}
 */
async function findMentions(stateGraph, sessions) {
  let mentions = new Map([...sessions].map(id => [id, []]));
  let pace = createPacer();
  let note = (value, place) => {
    let ids = new Set();
    mentionedIds(value, ids);
    for (let id of ids) mentions.get(id)?.push(place);
  };
  for (let [collection, records] of Object.entries(stateGraph.get(''))) {
    if (!records || typeof records !== 'object') {
      note(records, [collection, null]);
      continue;
    }
    for (let [key, record] of Object.entries(records)) {
      note([key, record], [collection, key]);
      await pace();
    }
  }
  return mentions;
}

const owner = Object.freeze({
  card: id => `card:${id}`,
  project: key => `project:${key}`,
  main: 'main',
});

/**
 * The owners behind one record of the state, by its collection. Each throws `Kept` when the record is in use or its cards
 * are not known.
 *
 * @param {any} stateGraph
 * @returns {(place: [collection: string, id: string|null], sessionId: string) => string[]}
 */
function createOwners(stateGraph) {
  let history = taskHistory(stateGraph);

  function ofCard(cardId) {
    if (!cardId) throw new Kept('its card is unknown');
    return [owner.card(cardId)];
  }

  function ofRun(run) {
    if (!FINAL_RUN_STATUSES.has(run.status)) throw new Kept('a run is not over');
    return [...ofCard(run.cardId), ...(run.projectOrchestrator ? ofOrchestrator(run.projectOrchestrator) : [])];
  }

  // The session of an orchestrator serves all its cards, also those it has not seen yet. Without a project id nobody can
  // tell which those are.
  function ofOrchestrator(key) {
    if (key !== MAIN_SCOPE && !stateGraph.get(`projectOrchestrators/${key}`)) throw new Kept('the project of an orchestrator is unknown');
    return [key === MAIN_SCOPE ? owner.main : owner.project(key)];
  }

  function assertClosed(chat) {
    if (!chat.archivedAt || chat.pendingTaskId) throw new Kept('a chat is open');
  }

  function ofChat(chat, id) {
    assertClosed(chat);
    return ofCard(history.cardOf({
      ...chat,
      id,
    }));
  }

  function ofTask(task, id, seen = new Set()) {
    if (!FINAL_TASK_STATUSES.has(task.status) || seen.has(id)) throw new Kept('a task is not over');
    seen.add(id);
    let chatId = task.chatId ?? task.chat_id;
    let chat = chatId && stateGraph.get(`chats/${chatId}`);
    if (chat) assertClosed(chat);
    let run = history.byTask.get(id);
    if (run) return ofRun(stateGraph.get(`workflowRuns/${run.id}`) ?? run);
    let cardId = task.workflowCardId ?? task.workItemId;
    if (cardId) return ofCard(cardId);
    let parentId = task.delegatedBy ?? task.parentId;
    let parent = parentId && stateGraph.get(`tasks/${parentId}`);
    if (parent) return ofTask(parent, parentId, seen);
    return chat ? ofChat(chat, chatId) : ofCard(null);
  }

  // An inbox remembers the events it has handled; only what still waits there is work.
  function ofInbox({ seen: _seen, retainedIds: _retainedIds, cursor: _cursor, ...open }, id, sessionId) {
    let ids = new Set();
    mentionedIds(open, ids);
    if (ids.has(sessionId)) throw new Kept('an orchestrator has not handled it');
    return [];
  }

  // It was prepared for the chat it is stored under.
  function ofPreparation(preparation, chatId) {
    let chat = stateGraph.get(`chats/${chatId}`);
    return chat ? ofChat(chat, chatId) : [];
  }

  let onlyNamesIt = () => [];
  let byCollection = {
    workflowCards: (card, id) => ofCard(id),
    workflowLeases: (lease, id) => ofCard(id),
    workflowChecks: (checks, id) => ofCard(id),
    workflowTransitions: event => ofCard(event.cardId),
    workflowRuns: ofRun,
    projectOrchestrators: (record, id) => ofOrchestrator(id),
    orchestrationMain: () => ofOrchestrator(MAIN_SCOPE),
    orchestratorInboxes: ofInbox,
    improvementProposals: onlyNamesIt,
    improvementProposalCalls: onlyNamesIt,
    orchestrationCheckpoints: onlyNamesIt,
    runPreparations: ofPreparation,
    chats: ofChat,
    tasks: (task, id) => ofTask(task, id),
  };

  return ([collection, id], sessionId) => {
    let read = id === null ? null : byCollection[collection];
    if (!read) throw new Kept(`nobody knows what ${collection} needs it for`);
    let record = stateGraph.get(collection)?.[id];
    return record === undefined ? [] : read(record, id, sessionId);
  };
}

/**
 * When each owner was finished: a card, or everything an orchestrator is responsible for.
 *
 * @param {any} stateGraph
 * @param {(cardId: string) => number|null} cardFinishedAt
 * @returns {(name: string) => number|null}
 */
function ownerFinishTimes(stateGraph, cardFinishedAt) {
  let cards = Object.values(stateGraph.get('workflowCards') ?? {});
  /** @type {Map<string, number|null>} */
  let known = new Map();

  function lastOf(ids) {
    let last = 0;
    for (let id of ids) {
      let at = cardFinishedAt(id);
      if (at === null) return null;
      last = Math.max(last, at);
    }
    return last || null;
  }

  function read(name) {
    if (name.startsWith('card:')) return cardFinishedAt(name.slice('card:'.length));
    if (name === owner.main) return lastOf(cards.map(card => card.id));
    let key = name.slice('project:'.length);
    let projectId = stateGraph.get(`projectOrchestrators/${key}`)?.projectId;
    if (!projectId) return finishedAt(owner.main);
    let runs = Object.values(stateGraph.get('workflowRuns') ?? {}).filter(run => run.projectOrchestrator === key);
    return lastOf([...cards.filter(card => card.projectId === projectId).map(card => card.id), ...runs.map(run => run.cardId)]);
  }

  function finishedAt(name) {
    if (!known.has(name)) known.set(name, read(name));
    return known.get(name);
  }

  return finishedAt;
}

/**
 * The owners and finish times of the present state, read once and again only after the board has changed.
 *
 * @param {any} stateGraph
 * @param {() => number} now
 */
function followBoard(stateGraph, now) {
  let changes = 0;
  let view = null;
  let onCommit = ({ ops }) => {
    if (ops.some(op => BOARD_PATH.test(op.path))) changes += 1;
  };
  stateGraph.on('commit', onCommit);
  return {
    async current() {
      if (view?.changes !== changes) {
        let readAt = changes;
        let cardFinishedAt = await readFinishTimes(stateGraph, now);
        view = {
          changes: readAt,
          ownersOf: createOwners(stateGraph),
          finishedAt: ownerFinishTimes(stateGraph, cardFinishedAt),
        };
      }
      return view;
    },
    stop: () => stateGraph.off('commit', onCommit),
  };
}

/**
 * Whether the state lets a conversation go: it is named, each record belongs to finished owners, and the last of them was
 * finished a day ago.
 */
function isFinished(sessionId, places, { ownersOf, finishedAt }, now) {
  try {
    let owners = new Set(places.flatMap(place => ownersOf(place, sessionId)));
    return owners.size > 0 && [...owners].every((name) => {
      let at = finishedAt(name);
      return at !== null && now - at >= REST_MS;
    });
  } catch (error) {
    if (error instanceof Kept) return false;
    throw error;
  }
}

/**
 * @typedef {object} ArchiveOptions
 * @property {any} stateGraph emits `commit` with the operations of each change
 * @property {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Folders} [folders]
 * @property {() => number} [now]
 * @property {AbortSignal} [signal] ends the packing process
 * @property {typeof packingRefusal} [refusal] why nothing may be packed now
 */

/**
 * Packs the saved conversations of finished cards, one after the other, in a process of its own.
 *
 * @param {ArchiveOptions} options
 * @returns {Promise<{packed: string[], failed: {sessionId: string, error: string}[], stopped: string|null}>} `stopped`: why
 *   the pass ended before it had looked at all
 */
export async function archiveFinishedConversations({
  stateGraph, folders = conversationFolders(), now = Date.now, signal, refusal = packingRefusal,
}) {
  let result = {
    packed: [],
    failed: [],
    stopped: null,
  };
  if (!canPackConversations()) return {
    ...result,
    stopped: 'this Node.js version has no zstd compression',
  };
  let start = now();
  let rested = (await listConversations(folders.projects)).filter(({ mtimeMs }) => start - mtimeMs >= REST_MS);
  let hasLeftovers = (await listLeftovers(folders)).length > 0;
  if (!rested.length && !hasLeftovers) return result;
  let mentions = await findMentions(stateGraph, new Set(rested.map(({ sessionId }) => sessionId.toLowerCase())));
  let board = followBoard(stateGraph, now);
  let packer = null;
  let pace = createPacer();
  try {
    if (hasLeftovers) {
      result.stopped = await refusal(folders, 0);
      if (result.stopped) return result;
      packer = startPacker(folders, signal);
      result.failed.push(...await packer.clear());
    }
    for (let conversation of rested) {
      if (signal?.aborted || now() - start >= PASS_MS) break;
      await pace();
      let id = conversation.sessionId.toLowerCase();
      // Asked again directly before the original goes: packing takes time.
      let mayRemove = async () => isFinished(id, mentions.get(id), await board.current(), now());
      if (!await mayRemove()) continue;
      result.stopped = await refusal(folders, conversation.size);
      if (result.stopped) break;
      packer ??= startPacker(folders, signal);
      try {
        let { packed, reason } = await packer.pack(conversation, mayRemove);
        if (packed) result.packed.push(conversation.sessionId);
        else if (reason === 'no_space') result.stopped = 'the disk has too little free space for the archive';
      } catch (error) {
        result.failed.push({
          sessionId: conversation.sessionId,
          error: error.message,
        });
      }
      if (result.stopped || packer.ended) break;
    }
  } catch (error) {
    if (!packer?.ended) throw error;
    result.stopped = error.message;
  } finally {
    board.stop();
    await packer?.finish();
  }
  return result;
}
