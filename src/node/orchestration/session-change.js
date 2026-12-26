// A resumed run whose answer came from another session than the one it was asked to continue. Agent Pool keeps the answer;
// the turn that decides on it has to know that the earlier conversation may be missing there.
import { validSessionId } from '../session-id.js';

const EVIDENCE = new Set(['other_session', 'uncertain']);

/**
 * @typedef {object} SessionChange
 * @property {string} provider
 * @property {string} requestedSessionId
 * @property {string} actualSessionId the next resume continues this one
 * @property {'other_session'|'uncertain'} evidence
 */

/**
 * The change Agent Pool reported, or null. A tool result without the ids says nothing the Portal can use.
 * @param {any} value
 * @returns {SessionChange|null}
 */
export function normalizeSessionChange(value) {
  let requestedSessionId = validSessionId(value?.requestedSessionId);
  let actualSessionId = validSessionId(value?.actualSessionId);
  if (!requestedSessionId || !actualSessionId || requestedSessionId === actualSessionId
    || !EVIDENCE.has(value.evidence) || !/^[a-z][a-z0-9_-]{0,40}$/.test(value.provider)) return null;
  return {
    provider: value.provider,
    requestedSessionId,
    actualSessionId,
    evidence: value.evidence,
  };
}

/**
 * What a deciding turn reads about the newest ended run of its card and the newest ended turn of its own session.
 * @param {object[]} runs all runs of the board
 * @param {{cardId: string, sessionKey: string}} turn
 * @returns {string}
 */
export function sessionChangeBlock(runs, { cardId, sessionKey }) {
  let ended = runs.filter(run => run.completedAt && run.taskIds?.length).sort((a, b) => a.completedAt - b.completedAt);
  let own = ended.findLast(run => run.projectOrchestrator === sessionKey);
  let work = ended.findLast(run => run.cardId === cardId && !run.projectOrchestrator);
  let lines = [own, work].filter(run => run?.sessionChange).map(run => {
    let { requestedSessionId, actualSessionId, evidence } = run.sessionChange;
    let effect = evidence === 'other_session' ? 'does not hold the earlier conversation' : 'may not hold the earlier conversation';
    let advice = run === own ? 'Read the card, its runs and its results instead of relying on memory.'
      : 'Check its answer against the task and the earlier results before you accept it.';
    return `- ${run === own ? 'Your last turn' : 'The last work'} ${run.id} was to continue session ${requestedSessionId} and answered in ${actualSessionId}, which ${effect}. ${advice}`;
  });
  return lines.length ? ['\n\nA conversation was not continued as ordered:', ...lines].join('\n') : '';
}
