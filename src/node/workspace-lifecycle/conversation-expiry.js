// Packed conversations of finished work, removed some time after the work was over. Every condition has to be proven from
// the present state directly before the removal; whatever is not known keeps the archive.
import fs from 'node:fs/promises';
import path from 'node:path';

import { conversationFolders, listLeftovers } from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { ignoreMissing, takeLock } from '../../../packages/agent-pool-mcp/src/runner/conversation-files.js';
import { listArchives } from '../../../packages/agent-pool-mcp/src/runner/conversation-records.js';
import { chatAccess } from '../orchestration/chat-access.js';
import { taskHistory } from '../orchestration/task-history.js';
import { isOrchestratorAgent } from '../project-orchestrators.js';
import { packingRefusal } from './conversation-host.js';
import { finishRemovals, removeArchives } from './conversation-removals.js';
import { findMentions, followState, namesInText } from './conversations.js';
import { lineOf, readFinishTimes } from './finished-cards.js';
import { PACKING } from './settings.js';
import { createPacer } from './sliced.js';

const HOUR_MS = 60 * 60 * 1000;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
const HELPER_STAGES = new Set(['execute', 'audit', 'publish']);
const ORCHESTRATOR_RECORDS = new Set(['projectOrchestrators', 'orchestrationMain']);
const DRIFT_MS = 60_000;
// What nobody can find out later: these stay for good.
const UNKNOWN = {
  work: 'its record does not name the work it was for',
  use: 'nothing names it any more',
  role: 'the role of a run on it is not known',
  row: 'the end of its tracker row is not known here',
  chat: 'a chat of it cannot be read',
};

/**
 * Whether the clock has run evenly for an hour. One that was set forward would make everything look old.
 *
 * @param {() => number} [now]
 * @param {() => number} [uptime]
 * @returns {() => boolean} asked on every pass
 */
export function createClockCheck(now = Date.now, uptime = () => performance.now()) {
  let last = null;
  let evenSince = 0;
  return () => {
    let at = {
      wall: now(),
      run: uptime(),
    };
    if (!last || Math.abs((at.wall - last.wall) - (at.run - last.run)) > DRIFT_MS) evenSince = at.run;
    last = at;
    return at.run - evenSince >= HOUR_MS;
  };
}

function recordProblem(archives, before) {
  for (let { problem, manifest } of archives) {
    if (problem) return 'an archive or its record is damaged';
    if (manifest.isFragment) return 'a fragment of it is packed';
    let { packedFor, packedAt } = manifest;
    let isComplete = Array.isArray(packedFor?.cards) && packedFor.cards.length > 0 && packedFor.cards.every(card => typeof card?.id === 'string')
      && packedFor.isDirectChat === false && Array.isArray(packedFor.namedBy);
    if (!isComplete) return UNKNOWN.work;
    if (packedFor.namedBy.length) return 'a text names it';
    if (!(packedAt <= before)) return 'it was packed a short time ago';
  }
  return null;
}

// Every run on the session has to be known, and none an orchestrator's.
function roleProblem(stateGraph, byTask, id, places) {
  let ofOrchestrator = 'it is an orchestrator\'s';
  let runs = [];
  for (let [collection, key] of places) {
    let record = stateGraph.get(collection)?.[key];
    if (ORCHESTRATOR_RECORDS.has(collection)) return ofOrchestrator;
    if (collection === 'chats' && isOrchestratorAgent(record?.agent)) return ofOrchestrator;
    if (collection === 'workflowRuns' && record?.status !== 'recovery_detected') runs.push(record);
    if (collection === 'tasks' && (key.toLowerCase() === id || record?.sessionId?.toLowerCase() === id)) runs.push(byTask.get(key));
  }
  if (runs.some(run => run?.projectOrchestrator || run?.roleRouting?.stage === 'orchestrate' || isOrchestratorAgent(run?.roleRouting?.agent))) return ofOrchestrator;
  return runs.length && runs.every(run => HELPER_STAGES.has(run?.roleRouting?.stage)) ? null : UNKNOWN.role;
}

// What a person wrote after the end of the work makes it a personal chat, which stays. The task record that says so too is
// soon deleted. A chat from before `personAt` only has its messages; those of the host are older than the end.
function personProblem(stateGraph, places, cards, endOf) {
  let ofPerson = 'a person wrote in its chat or on its card';
  let isLater = (at, end) => !(at <= end);
  let isFromPerson = ({ kind, authorRole }) => authorRole === 'human' || kind === 'reply' && authorRole !== 'agent';
  for (let id of cards) {
    let comments = stateGraph.get('workflowCards')?.[id]?.metadata?.comments ?? [];
    if (comments.some(comment => isFromPerson(comment) && isLater(comment.at, endOf(id)))) return ofPerson;
  }
  let end = Math.min(...cards.map(endOf));
  let chatIds = new Set(places.map(([collection, key]) => {
    if (collection === 'chats') return key;
    let run = collection === 'workflowRuns' ? stateGraph.get(collection)?.[key] : null;
    return run?.sessionChatId ?? run?.chatId;
  }).filter(Boolean));
  for (let chatId of chatIds) {
    if (chatAccess(stateGraph, chatId)?.personAt) return ofPerson;
    let chat = stateGraph.readWorkingChat(chatId);
    if (!chat) return UNKNOWN.chat;
    if (chat.messages?.some(message => message.role === 'user' && isLater(message.ts, end))) return ofPerson;
  }
  return null;
}

// What a file or folder beside the conversations is named after: an original, a side folder, `.kept-*`, one out of its place.
async function sessionsInPlace(folders) {
  let sessions = new Set((await listLeftovers(folders)).map(({ sessionId }) => sessionId.toLowerCase()));
  for (let project of await fs.readdir(folders.projects, { withFileTypes: true })) {
    if (project.isFile()) continue;
    for (let name of await fs.readdir(path.join(folders.projects, project.name)).catch(ignoreMissing) ?? []) {
      let [sessionId] = UUID.exec(name) ?? [];
      if (sessionId) sessions.add(sessionId.toLowerCase());
    }
  }
  return sessions;
}

/**
 * @typedef {object} RemovalOptions
 * @property {any} stateGraph emits `commit` with the operations of each change
 * @property {number|null} hours since the work was over; null removes nothing
 * @property {ReturnType<typeof import('../tracker-queue/row-end.js').createRowEndCheck>} readRowEnd
 * @property {boolean} [isDryRun] only says what would go
 * @property {() => boolean} [isClockEven]
 * @property {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Folders} [folders]
 * @property {() => number} [now]
 * @property {AbortSignal} [signal]
 * @property {typeof packingRefusal} [refusal]
 * @property {typeof PACKING} [limits]
 */

/**
 * @param {RemovalOptions} options
 * @returns {Promise<{removed: number, packedBytes: number, kept: Record<string, number>, keptUnknown: number, failed: {sessionId: string, error: string}[]}>}
 *   conversations; `kept` by reason, `keptUnknown` those of them that stay for good because something is not known
 */
export async function removeOldConversations({
  stateGraph, hours, readRowEnd, isDryRun = false, isClockEven = () => true, folders = conversationFolders(), now = Date.now,
  signal, refusal = packingRefusal, limits = PACKING,
}) {
  let result = {
    removed: 0,
    packedBytes: 0,
    kept: {},
    keptUnknown: 0,
    failed: [],
  };
  let archives = hours === null ? [] : await listArchives(folders.archive);
  if (!isDryRun) archives = await finishRemovals(folders, archives);
  if (!archives.length) return result;
  let start = now();
  /** @type {Map<string, typeof archives>} */
  let bySession = new Map();
  for (let archive of archives) bySession.set(archive.sessionId, [...(bySession.get(archive.sessionId) ?? []), archive]);
  let pace = createPacer();
  let follower = followState(stateGraph);
  let view = null;
  let readView = async () => {
    if (view?.version === follower.version()) return;
    let version = follower.version();
    view = {
      version,
      finishedAt: await readFinishTimes(stateGraph, now),
      byTask: taskHistory(stateGraph).byTask,
    };
  };

  function cardProblem(cardIds, before) {
    let cards = stateGraph.get('workflowCards') ?? {};
    for (let id of new Set(cardIds.flatMap(cardId => [...lineOf(cardId, cards)]))) {
      let card = cards[id];
      if (!card) return 'a card of the work was deleted';
      if (card.blockers?.length || card.metadata?.orchestratorBlock) return 'a card of the work is blocked';
      let finishedAt = view.finishedAt(id);
      if (finishedAt === null) return 'a card of the work is open, held or still needed';
      if (finishedAt > before) return 'the work was finished a short time ago';
      let row = card.metadata?.tracker ? readRowEnd(card.metadata.tracker) : 'over';
      if (row !== 'over') return row === 'open' ? 'the owner may still review the task' : UNKNOWN.row;
    }
    return null;
  }

  function problemOf(session, inPlace, known) {
    let id = session[0].sessionId.toLowerCase();
    let before = now() - hours * HOUR_MS;
    let problem = recordProblem(session, before);
    if (problem) return problem;
    if (inPlace.has(id)) return 'files of it are in a project folder';
    if (view.version !== follower.version()) return 'the board has just changed';
    let places = [...known, ...follower.writtenPlaces(id)];
    if (!places.length) return UNKNOWN.use;
    let cards = follower.cardsOf(id, places);
    if (!cards) return 'something can go on with it';
    problem = roleProblem(stateGraph, view.byTask, id, places);
    if (problem) return problem;
    if (places.some(place => namesInText(stateGraph, place, id))) return 'a text names it';
    let worked = [...cards, ...session.flatMap(({ manifest }) => manifest.packedFor.cards.map(card => card.id))];
    return cardProblem(worked, before) ?? personProblem(stateGraph, places, worked, view.finishedAt);
  }

  async function removeUnderLock(session, known) {
    let [{ sessionId }] = session;
    let release = takeLock(folders, sessionId);
    if (!release) return 'it is in use';
    try {
      let present = await listArchives(folders.archive, sessionId);
      let inPlace = await sessionsInPlace(folders);
      await readView();
      let problem = present.length ? problemOf(present, inPlace, known) : 'it is in use';
      if (!problem) await removeArchives(folders, sessionId, present, {
        removedAt: now(),
        hours,
      });
      return problem;
    } finally {
      release();
    }
  }

  try {
    let mentions = await findMentions(stateGraph, new Set([...bySession.keys()].map(id => id.toLowerCase())));
    let inPlace = await sessionsInPlace(folders);
    for (let [sessionId, session] of bySession) {
      if (signal?.aborted || (!isDryRun && now() - start >= limits.passMs)) break;
      await pace();
      let known = mentions.get(sessionId.toLowerCase());
      let problem;
      try {
        await readView();
        problem = problemOf(session, inPlace, known);
        if (!problem && !isDryRun) {
          // A removal needs no room: a full disk is no reason against it.
          if (!isClockEven() || await refusal(folders, -Infinity)) break;
          problem = await removeUnderLock(session, known);
        }
      } catch (error) {
        problem = 'it could not be checked or removed';
        result.failed.push({
          sessionId,
          error: error.message,
        });
      }
      if (problem) {
        result.kept[problem] = (result.kept[problem] ?? 0) + 1;
        if (Object.values(UNKNOWN).includes(problem)) result.keptUnknown += 1;
        continue;
      }
      result.removed += 1;
      result.packedBytes += session.reduce((sum, { manifest }) => sum + manifest.packedBytes, 0);
    }
  } finally {
    follower.stop();
  }
  return result;
}
