// The Paused part of the runtime continuity rehearsal (runtime-continuity-rehearsal.js). One row is added in
// Paused: intake never takes it until it moves to New. Another row is paused while its agent runs: the card is
// held, the agent stops at its checkpoint, and across the handover the row keeps its claim while nothing claims,
// resumes or recovers it; it continues on the same session only after it moves back to New.
import fs from 'node:fs';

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
 * @param {object} context
 * @param {(method: string, url: string, body?: object) => Promise<{status: number, body: any}>} context.api
 * @param {(title: string) => any} context.rowOf
 * @param {string} context.effectsFile
 */
export function createPausedProbe({ api, rowOf, effectsFile }) {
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
   * One observation of a row and its card.
   * @param {string} title
   * @param {string[]} [sessions]
   */
  async function sample(title, sessions = []) {
    let row = rowOf(title) ?? {};
    let cardId = row.session || null;
    let card = cardId ? (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card : null;
    let runs = cardId ? await runsOf(cardId) : [];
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
   * Samples a paused row until stopped and records every sample that breaks the pause: another status, another
   * claim token, a card no longer held, a live run, new agent effects, or a resume or recovery flag.
   * @param {string} title
   * @param {{claimToken: string, sessions: string[], effects: number}} baseline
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
    sessionsOf,
    effectsOf,
    watchParked,
  };
}
