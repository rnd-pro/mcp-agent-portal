import { CONTINUE_RUNS_PATTERN, decidingTurn } from './run-answer-turns.js';

const RESULT_LINE_PATTERN = /^[ \t]*WORKFLOW_RESULT:[ \t]*([a-z_]+)/gim;
const PROOF_LINE_PATTERN = /^[ \t]*(?:COMPLETION_PROOF|RELEASE_AUTH_PACKET)[ \t]*:[ \t]*(PASS|FAIL)\b/gim;
const NEXT_STAGE_LINE_PATTERN = /^NEXT_STAGE[ \t]*:[ \t]*(execute|audit)$/i;
const PASS_RESULT_VALUES = ['pass', 'passed', 'ok', 'success'];
const FAIL_RESULT_VALUES = ['fail', 'failed', 'blocked', 'rejected'];
const PROOF_MENTION_PATTERN = /COMPLETION_PROOF|RELEASE_AUTH_PACKET|\b(?:PASS|FAIL)(?:ED)?\b/;
const OTHER_RESULT_PATTERN = /WORKFLOW_RESULT(?!\W*completed\b)/i;

/**
 * Read a consistent explicit audit verdict from a worker's final answer.
 * @param {string|null} text
 * @returns {'pass'|'fail'|null}
 */
export function auditVerdict(text) {
  let result = lastWorkflowResult(text);
  let verdicts = new Set(proofLineVerdicts(text));
  if (PASS_RESULT_VALUES.includes(result)) verdicts.add('pass');
  if (FAIL_RESULT_VALUES.includes(result)) verdicts.add('fail');
  return verdicts.size === 1 ? [...verdicts][0] : null;
}

/**
 * Whether an answer names a verdict anywhere, also one that `auditVerdict` cannot read: contradicting, cut off, quoted
 * or in an earlier turn. Such an audit is never treated as one without a verdict.
 * @param {string|null|undefined} text
 * @returns {boolean}
 */
export function namesVerdict(text) {
  let value = String(text ?? '');
  return PROOF_MENTION_PATTERN.test(value) || OTHER_RESULT_PATTERN.test(value);
}

/**
 * The result of a run's final answer: the value of its last WORKFLOW_RESULT line. Only a line that starts with the
 * marker counts, so a quotation inside prose or backticks never decides.
 * @param {string|null|undefined} text
 * @returns {string|null}
 */
export function lastWorkflowResult(text) {
  let matches = [...decidingTurn(text).matchAll(RESULT_LINE_PATTERN)];
  return matches.length ? matches.at(-1)[1].toLowerCase() : null;
}

/**
 * The verdicts of the proof marker lines (COMPLETION_PROOF, RELEASE_AUTH_PACKET) of a final answer, lower-cased.
 * @param {string|null|undefined} text
 * @returns {string[]}
 */
export function proofLineVerdicts(text) {
  return [...decidingTurn(text).matchAll(PROOF_LINE_PATTERN)].map(match => match[1].toLowerCase());
}

/**
 * Why the orchestrator goes on past the run limit: the text of its CONTINUE_RUNS line, without the Markdown around it.
 * @param {string|null|undefined} text
 * @returns {string|null}
 */
export function continueRunsReason(text) {
  let [, marks, line] = decidingTurn(text).match(CONTINUE_RUNS_PATTERN) ?? [];
  let reason = line?.trim();
  if (marks && reason?.endsWith(marks)) reason = reason.slice(0, -marks.length).trim();
  return reason || null;
}

/**
 * Only an explicit final directive authorizes the stage. Examples in a plan or a fenced block do not.
 * @param {string|null|undefined} text
 * @returns {string|null}
 */
export function nextStageRequest(text) {
  let lines = decidingTurn(text).trimEnd().split(/\r?\n/);
  let match = NEXT_STAGE_LINE_PATTERN.exec(lines.pop().trimStart());
  if (!match) return null;
  return outsideFences(lines).open ? null : match[1].toLowerCase();
}

/**
 * The lines of a text that are in no fenced block. A block that is never closed holds the rest of the text.
 * @param {string[]} lines
 * @returns {{lines: string[], open: boolean}} `open`: the text ends inside a block
 */
export function outsideFences(lines) {
  let fence = null;
  let outside = [];
  for (let line of lines) {
    let marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1];
    if (!marker) {
      if (!fence) outside.push(line);
    } else if (!fence) fence = marker;
    else if (line.trim() === marker && marker.startsWith(fence)) fence = null;
  }
  return {
    lines: outside,
    open: Boolean(fence),
  };
}
