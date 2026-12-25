import { compactRedacted } from '../chat-events/redaction.js';

// The answer of the site's `verify` command, in the form the card keeps.

const STATE_OF_EXIT = {
  0: 'verified',
  2: 'pending',
  3: 'failed',
};
const CHECK_NAME = /^\w{1,40}$/;
const CHECK_STATE = /^(?:passed|pending|failed)$/;
const SHOWN_PROBLEMS = 5;
const REASON_LIMIT = 200;

/**
 * @typedef {object} LiveEvidence
 * @property {'verified'|'pending'|'failed'} state
 * @property {'publish'|'remove'} action
 * @property {string} commit the commit of the site the live version was compared with
 * @property {string|null} revision the content the page has to show; null for a removal
 * @property {string|null} pageSha256
 * @property {number|null} assetCount
 * @property {Record<string, 'passed'|'pending'|'failed'>} checks
 * @property {number|null} problemCount
 * @property {Array<{ check: string, reason: string }>} problems the first ones
 * @property {number|null} attempts
 * @property {number|null} seconds
 * @property {string} checkedAt
 */

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {{ code: unknown, stdout: string }} run
 * @param {{ kind: 'publish'|'remove', slug: string, contentHash?: string }} request
 * @param {string} commit
 * @returns {LiveEvidence|null} null when the run is no answer about exactly this change
 */
export function liveEvidence({ code, stdout }, { kind, slug, contentHash }, commit) {
  let state = STATE_OF_EXIT[String(code)];
  let result = parsed(stdout.trim().split('\n').at(-1));
  let revision = kind === 'remove' ? null : contentHash;
  let isAnswer = state && result?.state === state && result.action === kind && result.slug === slug
    && (result.revision ?? null) === revision && Number.isFinite(Date.parse(result.checkedAt));
  if (!isAnswer) return null;
  let checks = Object.entries(result.checks ?? {});
  if (!checks.length || !checks.every(([name, value]) => CHECK_NAME.test(name) && CHECK_STATE.test(value))) return null;
  if (state === 'verified' && checks.some(([, value]) => value !== 'passed')) return null;
  let count = value => (Number.isFinite(value) ? value : null);
  let problems = Array.isArray(result.problems) ? result.problems : [];
  return {
    state,
    action: kind,
    commit,
    revision,
    pageSha256: /^[0-9a-f]{64}$/.test(result.pageSha256) ? result.pageSha256 : null,
    assetCount: count(result.assetCount),
    checks: Object.fromEntries(checks),
    problemCount: count(result.problemCount),
    problems: problems.slice(0, SHOWN_PROBLEMS).map(problem => ({
      check: compactRedacted(problem?.check, REASON_LIMIT),
      reason: compactRedacted(withoutLinks(problem?.reason), REASON_LIMIT),
    })),
    attempts: count(result.attempts),
    seconds: count(result.seconds),
    checkedAt: new Date(result.checkedAt).toISOString(),
  };
}

/**
 * A link to an unlisted preview opens it, so no reason repeats one.
 * @param {unknown} text
 * @returns {string}
 */
export function withoutLinks(text) {
  return String(text ?? '').replace(/https?:\/\/\S+/g, '[link]');
}
