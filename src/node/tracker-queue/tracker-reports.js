// What the tracker queue reads from its dispatcher about a run, and what one poll reports.

/** @typedef {'running' | 'waiting' | 'done' | 'failed' | 'unknown'} TrackerRunState */

/**
 * A run's state, optionally with what to write back once it finished.
 * @typedef {object} TrackerRunReport
 * @property {TrackerRunState} state
 * @property {boolean} [accepted] the board's records end the task without a separate acceptance by the owner
 * @property {boolean} [working] a run works on the task now, whatever else the task waits for; without it a start status
 *   stays on the row. The plain state 'running' says the same
 * @property {boolean} [openTurn] the work is finished and only a turn that did not end yet keeps the task running
 * @property {number|null} [revision] the input revision the run's result belongs to
 * @property {string} [output] where the run's output lives (the mapped output field)
 * @property {string} [notification] result message for people (overrides the configured template)
 * @property {string} [commitId]
 * @property {number} [progress] run progress in percent, shown on the row
 * @property {string} [stage] one line for people: the active column and child, or the wait reason
 * @property {string} [kind] why a waiting run waits: 'decision' (a person must decide) or another wait
 * @property {string} [reason] what a waiting run waits for, or why a failed run failed; shown to people
 * @property {OpenQuestion[]} [questions] the questions behind a 'decision' wait; each is announced once
 * @property {string[]} [options] the labels of the options for `reason`, before they are part of its text
 * @property {string} [notice] what `reason` says beside the questions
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
    working: value === 'running',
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
// An owner cannot answer without the options, so questions with options get more room.
const ROLLUP_LIMIT_WITH_OPTIONS = 1500;
const SHORT_QUESTION_LIMIT = 60;
// Longer texts are cut before any other work on them.
const QUESTION_INPUT_LIMIT = 10_000;
const LABEL_INPUT_LIMIT = 1_000;
const LINKS_PER_QUESTION = 10;
// A cell holds 50,000 characters.
const EXTRA_LINKS_LIMIT = 10_000;
// What stands between two questions.
const SEPARATOR_LENGTH = 2;

/**
 * @param {TrackerRunReport} report
 * @returns {'person' | 'blocked' | 'able'}
 */
export function childRunState(report) {
  if (report.kind === 'decision') return 'person';
  return CANNOT_RUN_WAITS.has(report.kind) ? 'blocked' : 'able';
}

// Cut between words, so no part of a link is left.
function inputText(text, limit) {
  let whole = String(text ?? '');
  if (whole.length <= limit) return whole;
  let head = whole.slice(0, limit - 1);
  let end = head.lastIndexOf(' ');
  return `${(end > 0 ? head.slice(0, end) : head).trimEnd()}…`;
}

function clipped(text, limit) {
  let line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

const OPENING_BRACKETS = {
  ')': '(',
  ']': '[',
  '>': '<',
};

// Without the punctuation of the sentence around it; a closing bracket stays when the link opens it.
function bareLink(link) {
  let count = {};
  for (let char of link) count[char] = (count[char] ?? 0) + 1;
  let end = link.length;
  for (; end; end--) {
    let last = link[end - 1];
    let opening = OPENING_BRACKETS[last];
    let outside = opening ? count[last] > (count[opening] ?? 0) : '.,;:!?\'"*'.includes(last);
    if (!outside) break;
    count[last]--;
  }
  return link.slice(0, end);
}

// `](` ends the text of a Markdown link, which may be a link itself.
const LINK = /https?:\/\/(?:(?!\]\()\S)+/g;
const linksOf = text => (text.match(LINK) ?? []).map(bareLink);

// A clipped question keeps its links: they are what the owner has to open.
function clippedQuestion(text, limit) {
  let question = inputText(text, QUESTION_INPUT_LIMIT);
  let words = clipped(question, limit).split(' ');
  let links = [...new Set(linksOf(question))];
  let cut = words.at(-1).endsWith('…') ? bareLink(words.at(-1).slice(0, -1).split('](').at(-1).replace(/^\W+/, '')) : '';
  if (cut && links.some(link => link.startsWith(cut))) words[words.length - 1] = '…';
  let shown = new Set(linksOf(words.join(' ')));
  let missing = links.filter(link => !shown.has(link));
  let added = missing.slice(0, Math.max(0, LINKS_PER_QUESTION - shown.size));
  let left = missing.length - added.length;
  return [...words, ...added, ...(left ? [`${left} more ${left === 1 ? 'link' : 'links'}`] : [])].join(' ');
}

const oneSpaced = text => String(text ?? '').replace(/\s+/g, ' ').trim();

// Whether the text holds the label as words of its own, not inside a longer word.
function holdsLabel(text, label) {
  for (let at = label ? text.indexOf(label) : -1; at !== -1; at = text.indexOf(label, at + 1)) {
    if (!/[\p{L}\p{N}]/u.test((text[at - 1] ?? '') + (text[at + label.length] ?? ''))) return true;
  }
  return false;
}

function labelsOf(options) {
  return options.map(label => oneSpaced(inputText(label, LABEL_INPUT_LIMIT))).filter(Boolean);
}

// Every label, or none when the text already holds them all.
function labelsToList(text, options) {
  let labels = labelsOf(options);
  let line = oneSpaced(text);
  return labels.every(label => holdsLabel(line, label)) ? [] : labels;
}

/**
 * @param {string} question
 * @param {string[]} [options] labels
 * @returns {string} the question with its options below it, one per line, unless it holds them all itself
 */
export function questionWithOptions(question, options = []) {
  let text = inputText(question, QUESTION_INPUT_LIMIT);
  return [text, ...labelsToList(text, options)].join('\n');
}

// The question gives way to its options down to SHORT_QUESTION_LIMIT. Options without room are counted, never cut.
function boundedQuestion(question, options, limit) {
  let optionsLength = labelsOf(options).reduce((length, label) => length + label.length + 1, 0);
  let questionLimit = Math.max(SHORT_QUESTION_LIMIT, limit - optionsLength);
  let shown = clippedQuestion(question, questionLimit);
  // The links kept from the cut part need room too.
  for (let cut = questionLimit; shown.length > questionLimit && cut > SHORT_QUESTION_LIMIT;) {
    cut = Math.max(SHORT_QUESTION_LIMIT, cut - (shown.length - questionLimit));
    shown = clippedQuestion(question, cut);
  }
  let labels = labelsToList(shown, options);
  let room = limit - Math.min(shown.length, questionLimit);
  let listed = labels.filter(label => (room -= label.length + 1) >= 0);
  let left = labels.length - listed.length;
  return [
    shown,
    ...listed,
    ...(left ? [`${left} of ${options.length} options are not shown here. Open the card to read them.`] : []),
  ].join('\n');
}

/**
 * Several questions in one text. With options below them, an empty line shows which options belong to which question.
 * @param {string[]} texts
 * @returns {string}
 */
export function joinQuestions(texts) {
  return texts.join(texts.some(text => text.includes('\n')) ? '\n\n' : '; ');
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

// The room for one text: an even share, and what the shorter texts leave of theirs.
function sharedRoom(texts, limit) {
  let share = Math.floor(limit / Math.max(1, texts.length)) - SEPARATOR_LENGTH;
  let unused = texts.reduce((sum, text) => sum + Math.max(0, share - text.length), 0);
  return share + Math.floor(unused / Math.max(1, texts.filter(text => text.length > share).length));
}

/**
 * The questions the children ask a person, in one text for the row.
 * @param {Array<{id: string, title: string, state: string, question?: string, options?: string[], questionKey?: string}>} children
 * @returns {{reason: string, questions: OpenQuestion[]}}
 */
function childQuestions(children) {
  let waiting = children
    .filter(child => child.state === 'person')
    .sort((a, b) => a.id.localeCompare(b.id));
  let limit = Math.max(ROLLUP_ENTRY_LIMIT, Math.floor(ROLLUP_LIMIT / Math.max(1, waiting.length)));
  let hasOptions = waiting.some(child => child.options?.length);
  let rollupLimit = hasOptions ? ROLLUP_LIMIT_WITH_OPTIONS : ROLLUP_LIMIT;
  let wholes = waiting.map(({ title, question, options }) => (
    `${rollupTitle(title)}: ${options?.length ? questionWithOptions(oneSpaced(question), options) : clippedQuestion(question, limit)}`));
  let room = sharedRoom(wholes, rollupLimit);
  let texts = waiting.map(({ title, question, options }, index) => {
    if (!options?.length || wholes[index].length <= room) return wholes[index];
    let name = `${rollupTitle(title)}: `;
    return name + boundedQuestion(question, options, room - name.length);
  });
  let entries = [];
  let length = 0;
  // Links that had to stay push no question with options off the row, as long as the cell has room for them.
  let extraRoom = hasOptions ? EXTRA_LINKS_LIMIT : 0;
  for (let text of texts) {
    let extra = Math.min(extraRoom, text.length - text.replace(LINK, '').length);
    let counted = text.length - extra;
    if (entries.length && length + counted > rollupLimit) break;
    entries.push(text);
    length += counted + SEPARATOR_LENGTH;
    extraRoom -= extra;
  }
  let left = waiting.length - entries.length;
  return {
    reason: joinQuestions([...entries, ...(left ? [`${left} more`] : [])]),
    questions: waiting.map((child, index) => ({
      key: child.questionKey ?? child.id,
      text: texts[index],
    })),
  };
}

/**
 * @param {Array<{id: string, title: string, state: string, question?: string, options?: string[], questionKey?: string, guard?: TrackerRunReport}>} children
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
 * @param {Array<{id: string, title: string, state: string, question?: string, options?: string[], questionKey?: string}>} children
 * @returns {TrackerRunReport}
 */
export function questionsWithNotice(notice, children) {
  let { reason, questions } = childQuestions(children);
  return questions.length ? {
    state: 'waiting',
    kind: 'decision',
    reason: joinQuestions([reason, notice.reason]),
    questions,
    notice: notice.reason,
  } : notice;
}

/**
 * The question of a card with the open questions of its children, except one the card already repeats.
 * @param {TrackerRunReport} report
 * @param {Array<{id: string, title: string, state: string, question?: string, options?: string[], questionKey?: string}>} children
 * @returns {TrackerRunReport}
 */
export function withChildQuestions({ options, ...report }, children) {
  let text = questionWithOptions(report.reason, options);
  let repeats = child => text.includes(String(child.question ?? '').trim()) && !labelsToList(text, child.options ?? []).length;
  let others = childQuestions(children.filter(child => !repeats(child)));
  return {
    ...report,
    reason: others.questions.length ? joinQuestions([text, others.reason]) : text,
    questions: [
      ...(report.questions ?? []).map(question => ({
        ...question,
        text,
      })),
      ...others.questions,
    ],
  };
}
