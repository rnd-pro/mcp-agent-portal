// The inner execution loop of a card, without a model call between executor runs. The orchestrator assigns
// checklist items in its execute plan, the executor reports status lines in its final answer, and the board
// decides from recorded facts: resume the executor, hand off to the independent audit, or return to the
// orchestrator. An executor's mark is a claim. Only the audit accepts work.

const DEFAULTS = {
  noProgressRounds: 2,
  itemAttempts: 3,
  maxTokens: 95_000_000,
  maxCostUsd: 7,
  maxActiveMinutes: 120,
  freshSessionTokens: 150_000,
};

const PLAN_ITEM_PATTERN = /^[ \t]*[-*][ \t]+\[ \][ \t]+(?:(C\d+)[ \t]*[:.][ \t]*)?(.+)$/gim;
const STATUS_LINE_PATTERN = /^[ \t]*(?:[-*][ \t]+)?\**ITEM[ \t]+(C\d+|NEW)\**[ \t]*:[ \t]*\**[ \t]*(DONE|TRIED|BLOCKED|FAIL)\b\**[ \t]*[:\u2013\u2014-]*[ \t]*(.*)$/gim;
const TEXT_LIMIT = 600;

export const CONTINUATION_MESSAGE = 'Task resumed automatically because not all assigned checklist items are complete. '
  + 'Continue with the remaining items:';

/**
 * @typedef {object} ChecklistSettings
 * @property {boolean} enabled
 * @property {number} noProgressRounds rounds in a row without measurable progress before the orchestrator decides
 * @property {number} itemAttempts failed attempts at one item before it counts as unsolved
 * @property {number|null} maxTokens executor tokens of one assignment
 * @property {number|null} maxCostUsd API-equivalent executor cost of one assignment
 * @property {number|null} maxActiveMinutes executor run time of one assignment
 * @property {number|null} freshSessionTokens context size from which the next executor run starts a new session
 */

/**
 * @typedef {object} ChecklistItem
 * @property {string} id
 * @property {string} text
 * @property {boolean} claimed
 * @property {string|null} evidence
 * @property {number} attempts
 * @property {string|null} lastAttempt
 * @property {number} rejections
 * @property {string|null} rejectedEvidence
 * @property {string|null} finding why the last audit rejected it
 */

/**
 * @typedef {object} Checklist
 * @property {string} planRunId
 * @property {string} scope
 * @property {number} assignedAt
 * @property {ChecklistItem[]} items
 * @property {string[]} revisions
 * @property {number} idleRounds
 * @property {boolean} idleAttempted
 * @property {string|null} continueAfter
 * @property {boolean} [afterAudit]
 */

/**
 * @typedef {object} ChecklistDecision
 * @property {Checklist} checklist
 * @property {'continue'|'audit'|'orchestrator'} next
 * @property {'blocked'|'cannot_solve'|'stopped_early'|'no_progress'|'budget'|null} reason
 * @property {string|null} detail
 * @property {boolean} idle the round made no measurable progress
 */

/**
 * What the loop recorded on an executor run: how it started and what its end decided.
 * @typedef {object} ChecklistRound
 * @property {string|null} continues the run this one continued without the orchestrator
 * @property {boolean} freshSession started a new session because the previous context was too large
 * @property {number|null} previousContextTokens
 * @property {boolean} [idle]
 * @property {'continue'|'audit'|'orchestrator'|null} [next] null when the orchestrator decided as without the loop
 * @property {string|null} [reason]
 */

/**
 * @param {unknown} value
 * @param {number|null} fallback
 * @param {boolean} [nullable] an explicit null removes the limit
 * @returns {number|null}
 */
function positive(value, fallback, nullable = false) {
  if (nullable && value === null) return null;
  let number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * The loop settings of a board automation, or null when the board has none. They are kept while it is off.
 * @param {unknown} input
 * @returns {ChecklistSettings|null}
 */
export function normalizeChecklistLoop(input) {
  if (!input || typeof input !== 'object') return null;
  let source = /** @type {Record<string, unknown>} */ (input);
  return {
    enabled: source.enabled === true,
    noProgressRounds: Math.ceil(positive(source.noProgressRounds, DEFAULTS.noProgressRounds)),
    itemAttempts: Math.ceil(positive(source.itemAttempts, DEFAULTS.itemAttempts)),
    maxTokens: positive(source.maxTokens, DEFAULTS.maxTokens, true),
    maxCostUsd: positive(source.maxCostUsd, DEFAULTS.maxCostUsd, true),
    maxActiveMinutes: positive(source.maxActiveMinutes, DEFAULTS.maxActiveMinutes, true),
    freshSessionTokens: positive(source.freshSessionTokens, DEFAULTS.freshSessionTokens, true),
  };
}

function nextItemId(items) {
  return `C${Math.max(0, ...items.map(item => Number(item.id.slice(1)))) + 1}`;
}

function newItem(id, text) {
  return {
    id,
    text: text.trim().slice(0, TEXT_LIMIT),
    claimed: false,
    evidence: null,
    attempts: 0,
    lastAttempt: null,
    rejections: 0,
    rejectedEvidence: null,
    finding: null,
  };
}

/**
 * The checklist an execute plan assigns, or null when the plan has no `- [ ]` line.
 * @param {string|null|undefined} plan
 * @param {{planRunId: string, scope: string, revision: string|null, at: number}} assignment
 * @returns {Checklist|null}
 */
export function assignChecklist(plan, { planRunId, scope, revision, at }) {
  let matches = [...String(plan ?? '').matchAll(PLAN_ITEM_PATTERN)];
  if (!matches.length) return null;
  let named = new Set();
  let ids = matches.map(match => {
    let id = match[1]?.toUpperCase() ?? null;
    if (!id || named.has(id)) return null;
    named.add(id);
    return id;
  });
  let items = matches.flatMap((match, index) => ids[index] ? [newItem(ids[index], match[2])] : []);
  for (let [index, match] of matches.entries()) {
    if (!ids[index]) items.push(newItem(nextItemId(items), match[2]));
  }
  return {
    planRunId,
    scope,
    assignedAt: at,
    items,
    revisions: revision ? [revision] : [],
    idleRounds: 0,
    idleAttempted: false,
    continueAfter: null,
  };
}

/**
 * The status lines of a complete final answer, whatever its turns. The last line of an item wins, a template echoed
 * back is no report, and DONE without evidence claims nothing.
 * @param {string|null|undefined} text
 * @returns {{id: string, status: string, note: string}[]}
 */
export function checklistReport(text) {
  let named = new Map();
  let added = [];
  for (let match of String(text ?? '').matchAll(STATUS_LINE_PATTERN)) {
    let line = {
      id: match[1].toUpperCase(),
      status: match[2].toUpperCase(),
      note: match[3].trim().slice(0, TEXT_LIMIT),
    };
    if (line.note.startsWith('<') || (!line.note && (line.status === 'DONE' || line.id === 'NEW'))) continue;
    line.note ||= 'no detail given';
    if (line.id !== 'NEW') named.set(line.id, line);
    else if (!added.some(item => item.note === line.note)) added.push(line);
  }
  return [...named.values(), ...added];
}

/**
 * @param {{tokens?: number|null, cost?: number|null, startedAt?: number|null, completedAt?: number|null}[]} runs
 * @param {ChecklistSettings} settings
 * @returns {string|null} the exhausted limits, or null
 */
export function checklistBudgetBreach(runs, settings) {
  let sum = read => runs.reduce((total, run) => total + (Number(read(run)) || 0), 0);
  let tokens = sum(run => run.tokens);
  let cost = sum(run => run.cost);
  let minutes = sum(run => Math.max(0, Number(run.completedAt) - Number(run.startedAt))) / 60_000;
  let breaches = [
    settings.maxTokens !== null && tokens >= settings.maxTokens
      ? `${tokens} of ${settings.maxTokens} tokens` : null,
    settings.maxCostUsd !== null && cost >= settings.maxCostUsd
      ? `API-equivalent estimate $${cost.toFixed(2)} of $${settings.maxCostUsd}` : null,
    settings.maxActiveMinutes !== null && minutes >= settings.maxActiveMinutes
      ? `${Math.round(minutes)} of ${settings.maxActiveMinutes} minutes` : null,
  ].filter(Boolean);
  if (!breaches.length) return null;
  let unknown = runs.filter(run => run.cost === null || run.cost === undefined).length;
  return breaches.join(', ') + (unknown ? ` (${unknown} run(s) reported no cost)` : '');
}

/**
 * @param {Checklist} checklist
 * @returns {ChecklistItem[]}
 */
function openItems(checklist) {
  return checklist.items.filter(item => !item.claimed);
}

function stopDetail(sentence, checklist) {
  let open = openItems(checklist).map(item => `- ${item.id}: ${item.text}`
    + (item.attempts ? ` (tried ${item.attempts}x, last: ${item.lastAttempt})` : ' (no attempt reported)'));
  return [
    `Checklist loop stopped: ${sentence} ${checklist.items.length - open.length} of ${checklist.items.length} items are marked.`,
    ...(open.length ? ['Open items:', ...open] : []),
  ].join('\n');
}

/**
 * Decide the next step after a normal executor stop. Progress is a newly marked item with evidence, or a work
 * version this assignment has not seen before. The number of rounds alone never stops the loop.
 * @param {Checklist} checklist
 * @param {object} round
 * @param {string} round.runId
 * @param {string|null|undefined} round.text final answer of the run
 * @param {string|null} round.revision work version after the run
 * @param {object[]} round.runs executor runs of this assignment
 * @param {ChecklistSettings} settings
 * @returns {ChecklistDecision}
 */
export function decideChecklistRound(checklist, { runId, text, revision, runs }, settings) {
  let report = new Map(checklistReport(text).map(line => [line.id, line]));
  let marked = 0;
  let attempted = false;
  let blockers = [];
  let items = checklist.items.map(item => {
    let line = report.get(item.id);
    if (!line || item.claimed) return item;
    if (line.status === 'DONE' && line.note !== item.rejectedEvidence) {
      marked++;
      return {
        ...item,
        claimed: true,
        evidence: line.note,
      };
    }
    if (line.status === 'BLOCKED') blockers.push(`${item.id}: ${line.note}`);
    attempted = true;
    return {
      ...item,
      attempts: item.attempts + 1,
      lastAttempt: line.note,
    };
  });
  let baseline = checklist.revisions.length > 0;
  let unseen = Boolean(revision) && !checklist.revisions.includes(revision);
  let progress = marked > 0 || (baseline && unseen);
  // The first known work version has nothing to compare with, so its round is neither progress nor idle.
  let idle = !progress && !(unseen && !baseline);
  let next = {
    ...checklist,
    items,
    revisions: unseen ? [...checklist.revisions, revision] : checklist.revisions,
    idleRounds: progress ? 0 : checklist.idleRounds + Number(idle),
    idleAttempted: progress ? false : checklist.idleAttempted || attempted,
    continueAfter: null,
    afterAudit: false,
  };
  let open = openItems(next);
  let stop = (reason, sentence) => ({
    checklist: next,
    next: /** @type {const} */ ('orchestrator'),
    reason,
    detail: stopDetail(sentence, next),
    idle,
  });
  if (!open.length) {
    return {
      checklist: next,
      next: 'audit',
      reason: null,
      detail: null,
      idle,
    };
  }
  if (blockers.length) return stop('blocked', `the executor named a blocker (${blockers.join('; ')}).`);
  if (open.every(item => item.attempts >= settings.itemAttempts)) {
    return stop('cannot_solve', `every open item failed in ${settings.itemAttempts} or more attempts.`);
  }
  if (next.idleRounds >= settings.noProgressRounds) {
    return next.idleAttempted
      ? stop('no_progress', `${next.idleRounds} rounds in a row made no measurable progress, although items were attempted.`)
      : stop('stopped_early', `the executor stopped ${next.idleRounds} times in a row without attempting an open item.`);
  }
  let breach = checklistBudgetBreach(runs, settings);
  if (breach) return stop('budget', `the budget of this assignment is used up (${breach}).`);
  return {
    checklist: {
      ...next,
      continueAfter: runId,
    },
    next: 'continue',
    reason: null,
    detail: null,
    idle,
  };
}

/**
 * The checklist after a failed audit: the items it names are open again and its new findings are added. Null when
 * the audit names none or rejected an item repeatedly, which is the orchestrator's decision.
 * @param {Checklist} checklist
 * @param {{runId: string, text: string|null|undefined}} audit
 * @param {ChecklistSettings} settings
 * @returns {Checklist|null}
 */
export function reopenChecklist(checklist, { runId, text }, settings) {
  let failed = checklistReport(text).filter(line => line.status === 'FAIL');
  let named = new Map(failed.map(line => [line.id, line]));
  let items = checklist.items.map(item => named.has(item.id) ? {
    ...item,
    claimed: false,
    evidence: null,
    attempts: 0,
    lastAttempt: null,
    rejections: item.rejections + 1,
    rejectedEvidence: item.evidence,
    finding: named.get(item.id).note,
  } : item);
  for (let line of failed.filter(item => item.id === 'NEW')) items.push(newItem(nextItemId(items), line.note));
  let next = {
    ...checklist,
    items,
    idleRounds: 0,
    idleAttempted: false,
    continueAfter: runId,
    afterAudit: true,
  };
  if (!openItems(next).length) return null;
  return items.some(item => item.rejections >= settings.noProgressRounds) ? null : next;
}

/**
 * @param {Checklist} checklist
 * @returns {string}
 */
function reportFormat(checklist) {
  let id = openItems(checklist)[0]?.id ?? checklist.items[0].id;
  return [
    'End your final answer with one status line for every item you worked on:',
    `ITEM ${id}: DONE - <evidence: command and result, or file>`,
    `ITEM ${id}: TRIED - <what you did and why it failed>`,
    `ITEM ${id}: BLOCKED - <environment, permission, instruction or decision: what is missing>`,
    'Use BLOCKED only when you cannot go on without help. DONE is a claim that an independent audit checks. '
      + 'Give no line for an item you did not work on. Then add the WORKFLOW_RESULT line.',
  ].join('\n');
}

/**
 * The open items of an execute run with the report format; `opening` is the first line.
 * @param {Checklist} checklist
 * @param {string} [opening]
 * @returns {string}
 */
export function checklistWorkBlock(checklist, opening = 'Assigned checklist items:') {
  return [
    opening,
    ...openItems(checklist).map(item => `- [ ] ${item.id}: ${item.text}`
      + (item.finding ? `\n  Rejected by the audit: ${item.finding}` : '')),
    '',
    reportFormat(checklist),
  ].join('\n');
}

/**
 * The part of the checklist a new session cannot know: the marked items with their evidence and the last failed
 * attempts at the open ones.
 * @param {Checklist} checklist
 * @returns {string}
 */
export function checklistStateBlock(checklist) {
  let marked = checklist.items.filter(item => item.claimed);
  let tried = openItems(checklist).filter(item => item.attempts);
  return [
    ...(marked.length ? [
      'Items marked in earlier rounds. Keep this work and do not repeat it:',
      ...marked.map(item => `- [x] ${item.id}: ${item.text}\n  Evidence: ${item.evidence}`),
    ] : []),
    ...(tried.length ? [
      'Earlier attempts at the open items:',
      ...tried.map(item => `- ${item.id}: tried ${item.attempts}x, last: ${item.lastAttempt}`),
    ] : []),
  ].join('\n');
}

/**
 * @returns {string} how the orchestrator assigns checklist items
 */
export function checklistPlanBlock() {
  return 'Checklist: write every piece of work in an execute plan as its own line `- [ ] C1: <result that can be checked>`. '
    + 'The board resumes the executor until all items are marked and then starts the audit without a turn of yours. '
    + 'You get the card back on a blocker, missing progress or a used-up budget.';
}

/**
 * @param {Checklist} checklist
 * @returns {string} the executor's claims and how the auditor names a failed item
 */
export function checklistAuditBlock(checklist) {
  return [
    'Executor claims per checklist item. Treat them as unverified:',
    ...checklist.items.map(item => `- ${item.id}: ${item.text}\n  Claimed: ${item.evidence ?? 'no evidence'}`),
    'For every item that does not hold, add a line `ITEM <id>: FAIL - <finding>`. '
      + 'For a defect outside the list, add `ITEM NEW: FAIL - <finding>`. Any such line rules out a PASS.',
  ].join('\n');
}

/**
 * @param {unknown} value
 * @returns {ChecklistRound|null}
 */
export function normalizeChecklistRound(value) {
  if (!value || typeof value !== 'object') return null;
  let round = /** @type {Record<string, any>} */ (value);
  return {
    continues: round.continues ?? null,
    freshSession: round.freshSession === true,
    previousContextTokens: positive(round.previousContextTokens, null),
    ...(round.next === undefined ? {} : {
      idle: round.idle === true,
      next: round.next,
      reason: round.reason ?? null,
    }),
  };
}

/**
 * The counters of a card, from its run records and review facts.
 * @param {{runs?: object[], workReviewFacts?: object[]}} card
 * @returns {{continuations: number, orchestratorRuns: number, executorRuns: number, idleRounds: number,
 * freshSessions: number, returns: Record<string, number>, auditFailures: number, tokens: number,
 * cost: number|null, unknownCostRuns: number}}
 */
export function checklistCounters({ runs = [], workReviewFacts = [] }) {
  let own = runs.filter(run => run.roleRouting?.stage);
  let rounds = own.map(run => run.checklistRound).filter(Boolean);
  let priced = own.filter(run => run.cost !== null && run.cost !== undefined);
  /** @type {Record<string, number>} */
  let returns = {};
  for (let round of rounds) {
    if (round.next === 'orchestrator') returns[round.reason] = (returns[round.reason] ?? 0) + 1;
  }
  let staged = stage => own.filter(run => run.roleRouting.stage === stage).length;
  return {
    continuations: rounds.filter(round => round.continues).length,
    orchestratorRuns: staged('orchestrate'),
    executorRuns: staged('execute'),
    idleRounds: rounds.filter(round => round.idle).length,
    freshSessions: rounds.filter(round => round.freshSession).length,
    returns,
    auditFailures: workReviewFacts.filter(fact => fact.review && fact.verdict === 'fail').length,
    tokens: own.reduce((total, run) => total + (run.tokens ?? 0), 0),
    cost: priced.length ? priced.reduce((total, run) => total + run.cost, 0) : null,
    unknownCostRuns: own.length - priced.length,
  };
}
