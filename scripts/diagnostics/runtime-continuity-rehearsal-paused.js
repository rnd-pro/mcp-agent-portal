// The Paused part of the runtime continuity rehearsal (runtime-continuity-rehearsal.js). One row is added in
// Paused: intake never takes it until it moves to New. Another row is paused while its card runs, before the
// handover, and again while its agent runs the execute stage: the card is held, the agent stops at its
// checkpoint, and the row keeps its claim while nothing claims, resumes or recovers it; it continues on the
// same session only after it moves back to New. The second pause also outlives a stop of the backend that lasts
// longer than the claim's lease.
import fs from 'node:fs';
import path from 'node:path';

import { waitFor } from './runtime-continuity-rehearsal-parts.js';

const BOARD_TICK_MS = 60_000;
const LIVE_RUN_STATUSES = new Set([
  'requested',
  'running',
  'recovering',
]);

/**
 * @param {string} claim the claim cell of a row
 * @returns {string} the claim token, which stays the same while the claim is only renewed
 */
export function claimToken(claim) {
  return /#(\S+)/.exec(claim ?? '')?.[1] ?? '';
}

/**
 * @param {string} claim the claim cell of a row
 * @returns {number} when the lease of the claim ends (epoch ms), NaN without a claim
 */
export function claimExpiry(claim) {
  return Date.parse(/until (\S+)/.exec(claim ?? '')?.[1] ?? '');
}

/**
 * @param {object} context
 * @param {(method: string, url: string, body?: object) => Promise<{status: number, body: any}>} context.api
 * @param {(title: string) => any} context.rowOf
 * @param {string} context.effectsFile
 * @param {string} context.agentLog
 * @param {string} context.stepsFile the step each stub session stopped before
 */
export function createPausedProbe({ api, rowOf, effectsFile, agentLog, stepsFile }) {
  let state = async path => (await api('GET', `/api/state?path=${encodeURIComponent(path)}`)).body?.value ?? {};

  async function runsOf(cardId) {
    return Object.values(await state('workflowRuns')).filter(run => run?.cardId === cardId);
  }

  // The agent sessions of a card's runs (the Claude session ids the stub agent writes its effects under).
  async function sessionsOf(cardId) {
    let tasks = await state('tasks');
    let taskIds = (await runsOf(cardId)).flatMap(run => run.taskIds ?? []);
    return [...new Set(taskIds.map(id => tasks[id]?.sessionId).filter(Boolean))];
  }

  function effectsOf(sessions) {
    if (!fs.existsSync(effectsFile)) return [];
    return fs.readFileSync(effectsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(effect => sessions.includes(effect.sessionId));
  }

  /**
   * Records every refused start of a card from its queue entry, with the time of the next try: the entry keeps only
   * the last refusal, and the log names each reason once.
   * @param {string} cardId
   */
  function watchRefusals(cardId) {
    let since = Date.now();
    let refusals = new Map();
    let timer = setInterval(async () => {
      let entries = await state('workflowQueueEntries').catch(() => ({}));
      for (let { cardId: owner, capacityWait: wait } of Object.values(entries)) {
        if (owner !== cardId || !(wait?.lastAt >= since)) continue;
        refusals.set(wait.lastAt, {
          afterMs: wait.lastAt - since,
          reason: wait.reason,
          // The first board tick that may try again.
          nextTryMs: (wait.retryAt ?? wait.lastAt) + BOARD_TICK_MS - since,
        });
      }
    }, 500);
    return () => {
      clearInterval(timer);
      return [...refusals.values()];
    };
  }

  /**
   * A line of the stub agent's run log for this session, written after `after`.
   * @param {string} sessionId
   * @param {string} event
   * @param {number} after
   * @param {boolean} [resumed] only a start that resumed the session
   */
  function agentEvent(sessionId, event, after, resumed) {
    if (!fs.existsSync(agentLog)) return null;
    return fs.readFileSync(agentLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      .find(entry => entry.sessionId === sessionId && entry.event === event && entry.at > after && (resumed === undefined || entry.resume === resumed)) ?? null;
  }

  /**
   * The session of the card's execute stage agent once it has written at least `minEffects` steps, or null. The
   * agent's run control file is named after its Agent Pool task, which the card's run lists.
   * @param {string} cardId
   * @param {number} minEffects
   */
  async function executeSession(cardId, minEffects) {
    let controlFiles = new Set((await runsOf(cardId)).flatMap(run => run.taskIds ?? [])
      .map(taskId => `${String(taskId).replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`));
    if (!controlFiles.size || !fs.existsSync(agentLog)) return null;
    let start = fs.readFileSync(agentLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      .find(entry => entry.event === 'start' && entry.stage === 'execute' && controlFiles.has(path.basename(entry.controlFile ?? '')));
    return start && effectsOf([start.sessionId]).length >= minEffects ? start.sessionId : null;
  }

  /**
   * One observation of a row and its card; effects count the steps of all the card's agent sessions (a
   * running task's session is listed once the task records it, so a known session can be passed).
   * @param {string} title
   * @param {string[]} [knownSessions]
   */
  async function sample(title, knownSessions = []) {
    let row = rowOf(title) ?? {};
    let cardId = row.session || null;
    let card = cardId ? (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card : null;
    let runs = cardId ? await runsOf(cardId) : [];
    let sessions = [...new Set([...knownSessions, ...(cardId ? await sessionsOf(cardId) : [])])];
    return {
      at: Date.now(),
      status: row.status ?? '',
      claimToken: claimToken(row.claim),
      cardId,
      recoveryFlags: card?.recoveryFlags ?? [],
      liveRuns: runs.filter(run => LIVE_RUN_STATUSES.has(run.status)).length,
      pausedRuns: runs.filter(run => run.status === 'paused').length,
      suspensionReached: runs.some(run => run.status === 'paused' && run.suspension?.reachedAt),
      effects: effectsOf(sessions).length,
    };
  }

  /**
   * What a restart must keep of a paused row: its claim, the hold of its card, every run with its checkpoint, the
   * agent session with the step it stopped before, and the work lease of the card (released at the checkpoint).
   * @param {string} title
   * @param {string} session
   */
  async function kept(title, session) {
    let row = rowOf(title);
    let card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(row.session)}`)).body?.card;
    let tasks = await state('tasks');
    let runs = (await runsOf(row.session)).sort((a, b) => a.startedAt - b.startedAt);
    return {
      status: row.status,
      claimToken: claimToken(row.claim),
      claimOwner: String(row.claim ?? '').split(' ')[0],
      blockers: card?.blockers ?? null,
      recoveryFlags: card?.recoveryFlags ?? null,
      columnId: card?.columnId ?? null,
      plan: card?.metadata?.plan?.text ?? null,
      runs: runs.map(run => ({
        id: run.id,
        status: run.status,
        suspension: run.suspension ?? null,
        sessions: (run.taskIds ?? []).map(id => tasks[id]?.sessionId ?? null),
      })),
      cardLease: (await state('workflowLeases'))[row.session] ?? null,
      checkpointStep: JSON.parse(fs.readFileSync(stepsFile, 'utf8'))[session] ?? null,
      agentStarts: agentStarts(session),
      effects: effectsOf([session]).length,
    };
  }

  function agentStarts(session) {
    return fs.readFileSync(agentLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(entry => entry.event === 'start' && entry.sessionId === session).length;
  }

  // The owner moved the row to Paused: resolves with the first sample where its card is held with no live run.
  function held(title) {
    return waitFor(async () => {
      let seen = await sample(title);
      return seen.recoveryFlags.includes('blocked') && !seen.liveRuns ? seen : null;
    }, { timeoutMs: 10_000, what: `${title} to be held` });
  }

  /**
   * Samples a paused row until stopped and records every sample that breaks the pause: another status, another
   * claim token, a card no longer held, a live run, new agent effects, or a resume or recovery flag.
   * @param {string} title
   * @param {{claimToken: string, effects: number, sessions?: string[]}} baseline
   * @param {number} [intervalMs]
   */
  function watchParked(title, baseline, intervalMs = 2000) {
    let samples = 0;
    let violations = [];
    let busy = false;
    let timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        let seen = await sample(title, baseline.sessions);
        samples += 1;
        let broken = [];
        if (!/^paused$/i.test(seen.status)) broken.push(`status ${seen.status}`);
        if (seen.claimToken !== baseline.claimToken) broken.push(`claim token ${seen.claimToken || 'none'}`);
        if (!seen.recoveryFlags.includes('blocked')) broken.push('card not held');
        if (seen.recoveryFlags.some(flag => flag === 'needs_resume' || flag === 'recovering')) broken.push(`flags ${seen.recoveryFlags.join(',')}`);
        if (seen.liveRuns) broken.push(`${seen.liveRuns} live runs`);
        if (seen.effects !== baseline.effects) broken.push(`effects ${baseline.effects} -> ${seen.effects}`);
        if (broken.length) violations.push({ at: seen.at, broken });
      } catch (error) {
        // The backend is replaced during the handover: a refused request is not a pause violation.
        if (!/ECONNREFUSED|ECONNRESET|socket hang up|timeout/.test(error.message)) violations.push({ at: Date.now(), broken: [error.message] });
      } finally {
        busy = false;
      }
    }, intervalMs);
    return {
      stop() {
        clearInterval(timer);
        return { samples, violations };
      },
    };
  }

  return {
    sample,
    held,
    kept,
    sessionsOf,
    effectsOf,
    executeSession,
    agentEvent,
    watchRefusals,
    watchParked,
  };
}
