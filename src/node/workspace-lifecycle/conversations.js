// Saved conversations that nothing goes on with, packed by the reconcile pass. The state decides: a conversation stays while
// a record that names it can still resume it or use it. A record nobody can place keeps it as well.
import {
  canPackConversations, conversationFolders, listConversations, listLeftovers,
} from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { taskHistory } from '../orchestration/task-history.js';
import { savedSessionOf } from '../session-id.js';
import { packingRefusal } from './conversation-host.js';
import { startPacker } from './conversation-packer-process.js';
import { removeEmptyFolders } from './conversation-folders.js';
import { readFinishTimes } from './finished-cards.js';
import { PACKING } from './settings.js';
import { createPacer } from './sliced.js';

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const FINAL_TASK_STATUSES = new Set(['done', 'completed', 'error', 'failed', 'cancelled', 'stopped']);
// The last two are notes about an interruption, not runs.
const FINAL_RUN_STATUSES = new Set(['completed', 'error', 'failed', 'cancelled', 'stopped', 'recovery_detected', 'clear']);
// After a change of these the owners have to be read again.
const BOARD_PATH = /^(?:workflowCards|workflowRuns|workflowBoards|projectOrchestrators)(?:\/|$)/;
// Fields that only record which run it was. Anywhere else an id was written down on purpose.
const RUN_FIELD = /task_?ids?$/i;
const SESSION_FIELD = /(?:task_?ids?|session(?:_?ids?)?)$/i;

/** Why a conversation stays: something can go on with it, or a record that names it is not understood. */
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

/** Whether a text or a field that is no plain record of a run names the session. */
function isWrittenDown(value, sessionId, recordField) {
  if (typeof value === 'string') return value.toLowerCase().includes(sessionId);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, item]) => !recordField.test(key) && isWrittenDown(item, sessionId, recordField));
}

/**
 * Whether a record names the session in a text, as evidence does.
 *
 * @param {any} stateGraph
 * @param {[collection: string, id: string|null]} place
 * @param {string} sessionId
 * @returns {boolean}
 */
export function namesInText(stateGraph, [collection, id], sessionId) {
  let records = stateGraph.get(collection);
  return isWrittenDown(id === null ? records : records?.[id], sessionId, SESSION_FIELD);
}

/**
 * Where the state names each session.
 *
 * @param {any} stateGraph
 * @param {Set<string>} sessions
 * @returns {Promise<Map<string, [collection: string, id: string|null][]>>}
 */
export async function findMentions(stateGraph, sessions) {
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

/**
 * @param {any} stateGraph
 * @returns {Set<string>} the chats MAIN and the project orchestrators have or had
 */
export function orchestratorChatsOf(stateGraph) {
  return new Set([stateGraph.get('orchestrationMain'), ...Object.values(stateGraph.get('projectOrchestrators') ?? {})]
    .flatMap(record => [record?.chatId, ...(record?.previousChatIds ?? [])]).filter(Boolean));
}

/**
 * A chat of a person belongs to no card and no orchestrator.
 * @param {any} stateGraph
 * @param {string|null|undefined} chatId
 * @param {Set<string>} [orchestratorChats]
 * @returns {boolean}
 */
export function isDirectChat(stateGraph, chatId, orchestratorChats = orchestratorChatsOf(stateGraph)) {
  let chat = chatId && stateGraph.get(`chats/${chatId}`);
  return Boolean(chat) && !chat.workItemKey && !chat.parentChatId && !orchestratorChats.has(chatId);
}

/**
 * The cards behind one record of the state, by its collection. Each throws `Kept` when something can go on with the session or
 * uses it. A start resumes only the session its chat names (`savedSessionOf`), and the chats of an open card are open.
 *
 * @param {any} stateGraph
 * @returns {(place: [collection: string, id: string|null], sessionId: string) => string[]}
 */
function createOwners(stateGraph) {
  let history = taskHistory(stateGraph);
  let orchestratorChats = orchestratorChatsOf(stateGraph);

  function ofCard(cardId) {
    if (!cardId) throw new Kept('its card is unknown');
    return [cardId];
  }

  function isOpen(cardId) {
    let card = stateGraph.get(`workflowCards/${cardId}`);
    return Boolean(card) && !history.closed(card);
  }

  function assertNotDirect(chatId) {
    if (isDirectChat(stateGraph, chatId, orchestratorChats)) throw new Kept('it is a direct chat');
  }

  function ofWorkCard(card, id, sessionId) {
    if (isOpen(id) && isWrittenDown(card, sessionId, RUN_FIELD)) throw new Kept('an open card names it');
    return ofCard(id);
  }

  function ofRun(run) {
    if (!FINAL_RUN_STATUSES.has(run.status)) throw new Kept('a run is not over');
    if (run.suspension && isOpen(run.cardId)) throw new Kept('a run was suspended');
    assertNotDirect(run.sessionChatId ?? run.chatId);
    return ofCard(run.cardId);
  }

  // Its next turn goes on with the session of its chat; these fields record earlier turns.
  function ofOrchestrator({ previousSessionIds: _previousSessionIds, lastTurn: _lastTurn, ...open }, sessionId) {
    let ids = new Set();
    mentionedIds(open, ids);
    if (ids.has(sessionId)) throw new Kept('an orchestrator goes on with it');
    return [];
  }

  function goesOn(chat, sessionId) {
    return !chat.archivedAt && savedSessionOf(chat)?.toLowerCase() === sessionId;
  }

  function ofChat(chat, id, sessionId) {
    if (goesOn(chat, sessionId)) throw new Kept('its chat goes on with it');
    if (!chat.archivedAt || chat.pendingTaskId) throw new Kept('a chat is open');
    assertNotDirect(id);
    return ofCard(history.cardOf({
      ...chat,
      id,
    }));
  }

  function ofTask(task, id, seen = new Set()) {
    if (!FINAL_TASK_STATUSES.has(task.status) || seen.has(id)) throw new Kept('a task is not over');
    seen.add(id);
    let chatId = task.chatId ?? task.chat_id;
    assertNotDirect(chatId);
    let run = history.byTask.get(id);
    let cardId = run ? null : task.workflowCardId ?? task.workItemId;
    if (task.suspended && isOpen(run?.cardId ?? cardId)) throw new Kept('a task was suspended');
    if (run) return ofRun(stateGraph.get(`workflowRuns/${run.id}`) ?? run);
    if (cardId) return ofCard(cardId);
    let parentId = task.delegatedBy ?? task.parentId;
    let parent = parentId && stateGraph.get(`tasks/${parentId}`);
    if (parent) return ofTask(parent, parentId, seen);
    let chat = chatId && stateGraph.get(`chats/${chatId}`);
    return ofCard(chat ? history.cardOf({
      ...chat,
      id: chatId,
    }) : null);
  }

  // An inbox remembers the events it has handled; only what still waits there is work.
  function ofInbox({ seen: _seen, retainedIds: _retainedIds, cursor: _cursor, ...open }, id, sessionId) {
    let ids = new Set();
    mentionedIds(open, ids);
    if (ids.has(sessionId)) throw new Kept('an orchestrator has not handled it');
    return [];
  }

  // It was prepared for the chat it is stored under.
  function ofPreparation(preparation, chatId, sessionId) {
    let chat = stateGraph.get(`chats/${chatId}`);
    if (!chat || (!goesOn(chat, sessionId) && !chat.pendingTaskId)) return [];
    return ofChat(chat, chatId, sessionId);
  }

  let onlyNamesIt = () => [];
  let byCollection = {
    workflowCards: ofWorkCard,
    workflowChecks: onlyNamesIt,
    workflowTransitions: onlyNamesIt,
    improvementProposals: onlyNamesIt,
    improvementProposalCalls: onlyNamesIt,
    orchestrationCheckpoints: onlyNamesIt,
    workflowRuns: ofRun,
    projectOrchestrators: (record, id, sessionId) => ofOrchestrator(record, sessionId),
    orchestrationMain: (value, field, sessionId) => ofOrchestrator({ [field]: value }, sessionId),
    orchestratorInboxes: ofInbox,
    runPreparations: ofPreparation,
    chats: ofChat,
    tasks: (task, id) => ofTask(task, id),
  };

  return ([collection, id], sessionId) => {
    let read = id === null || !Object.hasOwn(byCollection, collection) ? null : byCollection[collection];
    if (!read) throw new Kept(`nobody knows what ${collection} needs it for`);
    let record = stateGraph.get(collection)?.[id];
    return record === undefined ? [] : read(record, id, sessionId);
  };
}

/**
 * The present state during a pass: its owners, read again only after the board has changed, and the records that were written
 * since the pass began, which can name a session the first look did not find there.
 *
 * @param {any} stateGraph
 * @param {(collection: string, id: string|undefined) => void} [onWrite] told of each write
 */
export function followState(stateGraph, onWrite = () => {}) {
  let changes = 0;
  let view = null;
  /** @type {Map<string, Set<string>|null>} the written records of a collection; null means all of them */
  let written = new Map();
  let onCommit = ({ ops }) => {
    for (let { path } of ops) {
      if (BOARD_PATH.test(path)) changes += 1;
      let [collection, id] = path.split('/');
      onWrite(collection, id);
      if (id === undefined) written.set(collection, null);
      else if (!written.has(collection)) written.set(collection, new Set([id]));
      else written.get(collection)?.add(id);
    }
  };
  stateGraph.on('commit', onCommit);

  /** @returns {[collection: string, id: string|null][]} */
  function writtenPlaces(sessionId) {
    let found = [];
    for (let [collection, ids] of written) {
      let records = stateGraph.get(collection);
      let entries = records && typeof records === 'object' ? records : null;
      for (let id of entries ? ids ?? Object.keys(entries) : [null]) {
        let named = new Set();
        mentionedIds(entries ? [id, entries[id]] : records, named);
        if (named.has(sessionId)) found.push([collection, id]);
      }
    }
    return found;
  }

  function ownersOf() {
    if (view?.changes !== changes) {
      view = {
        changes,
        read: createOwners(stateGraph),
      };
    }
    return view.read;
  }

  return {
    /**
     * @param {string} sessionId
     * @param {[collection: string, id: string|null][]} known where the state names it
     * @returns {string[]|null} the cards it worked for, or null when it has to stay
     */
    cardsOf(sessionId, known) {
      try {
        let read = ownersOf();
        let cards = new Set(known.flatMap(place => read(place, sessionId)));
        return cards.size ? [...cards] : null;
      } catch (error) {
        if (error instanceof Kept) return null;
        throw error;
      }
    },
    writtenPlaces,
    /** @returns {number} another one after each change of the board */
    version: () => changes,
    stop: () => stateGraph.off('commit', onCommit),
  };
}

/**
 * What a later rule about the archive has to know, as it was when the conversation was packed.
 *
 * @typedef {object} PackedFor
 * @property {{id: string, columnId: string|null, finishedAt: number|null}[]} cards `finishedAt`: null while a card is open, held or
 *   needed by an open one
 * @property {boolean} isDirectChat
 * @property {{collection: string, id: string|null}[]} namedBy the records with a text that names it, as evidence does
 */

/**
 * @typedef {object} ArchiveOptions
 * @property {any} stateGraph emits `commit` with the operations of each change
 * @property {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Folders} [folders]
 * @property {() => number} [now]
 * @property {AbortSignal} [signal] ends the packing process
 * @property {typeof packingRefusal} [refusal] why nothing may be packed now
 * @property {typeof PACKING} [limits]
 */

/**
 * Packs the saved conversations nothing goes on with, one after the other, in a process of its own. A pass begins no further
 * one after a time and an amount; the next pass goes on.
 *
 * @param {ArchiveOptions} options
 * @returns {Promise<{packed: string[], failed: {sessionId: string, error: string}[], stopped: string|null}>} `stopped`: why
 *   the pass ended before it had looked at all
 */
export async function archiveFinishedConversations({
  stateGraph, folders = conversationFolders(), now = Date.now, signal, refusal = packingRefusal, limits = PACKING,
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
  let rested = (await listConversations(folders.projects)).filter(({ mtimeMs }) => start - mtimeMs >= limits.idleMs);
  let hasLeftovers = (await listLeftovers(folders)).length > 0;
  let follower = followState(stateGraph);
  let finishTimes = null;
  let describe = async (sessionId, cards, places) => {
    finishTimes ??= await readFinishTimes(stateGraph, now);
    return {
      cards: cards.map(id => ({
        id,
        columnId: stateGraph.get(`workflowCards/${id}`)?.columnId ?? null,
        finishedAt: finishTimes(id),
      })),
      isDirectChat: false,
      namedBy: places.filter(place => namesInText(stateGraph, place, sessionId))
        .map(([collection, id]) => ({
          collection,
          id,
        })),
    };
  };
  let bytes = 0;
  let packer = null;
  let pace = createPacer();
  try {
    let mentions = rested.length ? await findMentions(stateGraph, new Set(rested.map(({ sessionId }) => sessionId.toLowerCase()))) : null;
    if (hasLeftovers) {
      result.stopped = await refusal(folders, 0);
      if (result.stopped) return result;
      packer = startPacker(folders, signal);
      result.failed.push(...await packer.clear());
    }
    for (let conversation of rested) {
      if (signal?.aborted || now() - start >= limits.passMs || bytes >= limits.passBytes) break;
      await pace();
      let id = conversation.sessionId.toLowerCase();
      // Asked again directly before the original goes: packing takes time.
      let places = mentions.get(id);
      let mayRemove = async () => {
        let cards = follower.cardsOf(id, places);
        let packedFor = cards && await describe(id, cards, places);
        // Reading the finish times lets other work run, and a record written since the pass began can name the session.
        return follower.cardsOf(id, [...places, ...follower.writtenPlaces(id)]) && packedFor;
      };
      if (!follower.cardsOf(id, places)) continue;
      result.stopped = await refusal(folders, conversation.size);
      if (result.stopped) break;
      packer ??= startPacker(folders, signal);
      try {
        bytes += conversation.size;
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
    if (!result.stopped && !packer?.ended) {
      let { byTask } = taskHistory(stateGraph);
      await removeEmptyFolders(folders, {
        isOver: id => FINAL_RUN_STATUSES.has(byTask.get(id)?.status),
        before: start - limits.idleMs,
        signal,
      });
    }
  } catch (error) {
    if (!packer?.ended) throw error;
    result.stopped = error.message;
  } finally {
    follower.stop();
    await packer?.finish();
  }
  return result;
}
