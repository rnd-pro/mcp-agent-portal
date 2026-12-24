// What the tracker queue reads from its dispatcher about a run, and what one poll reports.

/** @typedef {'running' | 'waiting' | 'done' | 'failed' | 'unknown'} TrackerRunState */

/**
 * A run's state, optionally with what to write back once it finished.
 * @typedef {object} TrackerRunReport
 * @property {TrackerRunState} state
 * @property {number|null} [revision] the input revision the run's result belongs to
 * @property {string} [output] where the run's output lives (the mapped output field)
 * @property {string} [notification] result message for people (overrides the configured template)
 * @property {string} [commitId]
 * @property {number} [progress] run progress in percent, shown on the row
 * @property {string} [stage] one line for people: the active column and child, or the wait reason
 * @property {string} [kind] why a waiting run waits: 'decision' (a person must decide) or another wait
 * @property {string} [reason] what a waiting run waits for, or why a failed run failed; shown to people
 * @property {OpenQuestion[]} [questions] the questions behind a 'decision' wait; each is announced once
 * @property {string} [hint] how the owner answers one of several questions; the notification shows it below them
 * @property {{ key: string, text: string }} [answer] the orchestrator's last answer for the owner
 * @property {string[]} [asking] the cards with an open question, and the task's own card, which takes replies for them
 * @property {Record<string, string>} [replies] the owner's last reply (comment id) by card
 */

/**
 * @typedef {object} PollResult
 * @property {boolean} busy another process of this installation is polling the same source
 * @property {Array<{ taskId: string, rowKey: string, sessionId: string }>} claimed
 * @property {Array<{ taskId: string, state: string, reason?: string }>} finished
 * @property {Array<{ taskId: string, rowKey: string, reason: string, duplicateOf?: string }>} skipped
 * @property {Array<{ taskId: string, kind: string, revision: number }>} events logical events delivered
 */

/**
 * @param {TrackerRunState | TrackerRunReport} value
 * @returns {TrackerRunReport}
 */
export function runReport(value) {
  return typeof value === 'string' ? {
    state: value,
  } : value;
}

/**
 * @param {PollResult} result
 * @param {{ taskId: string, rowKey: string }} task
 * @param {string} reason
 */
export function skip(result, { taskId, rowKey }, reason) {
  result.skipped.push({
    taskId,
    rowKey,
    reason,
  });
}

/**
 * @param {boolean} [busy]
 * @returns {PollResult}
 */
export function emptyResult(busy = false) {
  return {
    busy,
    claimed: [],
    finished: [],
    skipped: [],
    events: [],
  };
}

const CANNOT_RUN_WAITS = new Set(['dependency', 'paused', 'hold', 'guard']);
const ROLLUP_ENTRY_LIMIT = 160;
const ROLLUP_LIMIT = 400;

/**
 * @param {TrackerRunReport} report
 * @returns {'person' | 'blocked' | 'able'}
 */
export function childRunState(report) {
  if (report.kind === 'decision') return 'person';
  return CANNOT_RUN_WAITS.has(report.kind) ? 'blocked' : 'able';
}

function clipped(text, limit) {
  let line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

// A clipped question keeps its links: they are what the owner has to open.
function clippedQuestion(text, limit) {
  let words = clipped(text, limit).split(' ');
  let links = (String(text ?? '').match(/https?:\/\/\S+/g) ?? []).filter(link => !words.includes(link));
  let cut = words.at(-1).endsWith('…') ? words.at(-1).slice(0, -1) : '';
  if (cut && links.some(link => link.startsWith(cut))) words[words.length - 1] = '…';
  return [...words, ...new Set(links)].join(' ');
}

/**
 * @param {string} title
 * @returns {string} how the row names a card that waits for the owner
 */
export function rollupTitle(title) {
  return clipped(title, ROLLUP_ENTRY_LIMIT);
}

/**
 * @param {string} title a card that asks
 * @returns {string} how the owner answers one of several cards on the row
 */
export function answerHint(title) {
  return `To answer one of these cards, add a line that starts with its title and a colon, for example "${rollupTitle(title)}: <answer>".`;
}

/**
 * @typedef {object} OpenQuestion
 * @property {string} key the same question keeps its key, a question asked again by a later run gets a new one
 * @property {string} text
 */

/**
 * The questions the children ask a person, in one text for the row.
 * @param {Array<{id: string, title: string, state: string, question?: string, questionKey?: string}>} children
 * @returns {{reason: string, questions: OpenQuestion[]}}
 */
function childQuestions(children) {
  let waiting = children
    .filter(child => child.state === 'person')
    .sort((a, b) => a.id.localeCompare(b.id));
  let limit = Math.max(ROLLUP_ENTRY_LIMIT, Math.floor(ROLLUP_LIMIT / Math.max(1, waiting.length)));
  let texts = waiting.map(child => `${rollupTitle(child.title)}: ${clippedQuestion(child.question, limit)}`);
  let entries = [];
  let length = 0;
  for (let text of texts) {
    if (entries.length && length + text.length > ROLLUP_LIMIT) break;
    entries.push(text);
    length += text.length + 2;
  }
  let left = waiting.length - entries.length;
  return {
    reason: [...entries, ...(left ? [`${left} more`] : [])].join('; '),
    questions: waiting.map((child, index) => ({
      key: child.questionKey ?? child.id,
      text: texts[index],
    })),
  };
}

/**
 * @param {Array<{id: string, title: string, state: string, question?: string, questionKey?: string, guard?: TrackerRunReport}>} children
 * @returns {TrackerRunReport | null}
 */
export function waitingRollupReport(children) {
  if (children.some(child => child.state === 'able')) return null;
  if (!children.some(child => child.state === 'person')) return children.find(child => child.guard)?.guard ?? null;
  return {
    state: 'waiting',
    kind: 'decision',
    ...childQuestions(children),
  };
}

/**
 * A notice the owner acts on, with the open questions of the children before it: a text on the row answers them.
 * @param {TrackerRunReport} notice
 * @param {Array<{id: string, title: string, state: string, question?: string, questionKey?: string}>} children
 * @returns {TrackerRunReport}
 */
export function questionsWithNotice(notice, children) {
  let { reason, questions } = childQuestions(children);
  return questions.length ? {
    state: 'waiting',
    kind: 'decision',
    reason: `${reason}; ${notice.reason}`,
    questions,
  } : notice;
}

/**
 * The question of a card with the open questions of its children, except one the card already repeats.
 * @param {TrackerRunReport} report
 * @param {Array<{id: string, title: string, state: string, question?: string, questionKey?: string}>} children
 * @returns {TrackerRunReport}
 */
export function withChildQuestions(report, children) {
  let others = childQuestions(children.filter(child => !report.reason?.includes(String(child.question ?? '').trim())));
  return others.questions.length ? {
    ...report,
    reason: `${report.reason}; ${others.reason}`,
    questions: [...(report.questions ?? []), ...others.questions],
  } : report;
}
