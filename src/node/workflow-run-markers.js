import { CONTINUE_RUNS_PATTERN, answerTurns, decidingTurn } from './run-answer-turns.js';

const RESULT_LINE_PATTERN = /^[ \t]*WORKFLOW_RESULT:[ \t]*([a-z_]+)/gim;
const PROOF_LINE_PATTERN = /^[ \t]*(?:COMPLETION_PROOF|RELEASE_AUTH_PACKET)[ \t]*:[ \t]*(PASS|FAIL)\b/gim;
const AUDIT_HEADING = /^ {0,3}#{1,6}[ \t]+(?:Quality[ \t]+)?Audit[ \t]+Verdict:[ \t]+(.*)$/;
const NEXT_STAGE_LINE_PATTERN = /^NEXT_STAGE[ \t]*:[ \t]*(execute|audit)$/i;
const PASS_RESULT_VALUES = ['pass', 'passed', 'ok', 'success'];
const FAIL_RESULT_VALUES = ['fail', 'failed', 'blocked', 'rejected'];

/**
 * Read escalation fields from the deciding answer. Quoted protocol examples are not instructions.
 * @param {string} text
 * @returns {{kind?: string, detail?: string, suggestion?: string, options?: string, lane?: string}}
 */
export function escalationFields(text) {
  let fields = {};
  for (let line of outsideFences(decidingTurn(text).split(/\r?\n/)).lines) {
    let match = line.match(/^[ \t]*ESCALATION_(KIND|DETAIL|SUGGESTION|OPTIONS|LANE):[ \t]*(.*)$/i);
    if (match) fields[match[1].toLowerCase()] = match[2].trim();
  }
  return fields;
}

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
 * Only a correlated final response may use an opening audit heading. A later turn supersedes that
 * heading, even when the later turn has no control markers. Keep the existing protocol for other answers.
 * @param {string} text
 * @returns {'pass'|'fail'|null}
 */
export function finalAuditVerdict(text) {
  let turns = answerTurns(text.replaceAll('\r\n', '\n'));
  let turn = turns.at(-1);
  let lines = turn.split('\n');
  let first = lines.findIndex(line => line.trim());
  let heading = lines[first]?.match(AUDIT_HEADING);
  let rest = outsideFences(lines.slice(heading ? first + 1 : 0));
  if (rest.lines.some(line => AUDIT_HEADING.test(line))) return null;
  if (!heading) {
    // A superseded heading must not expose a protocol verdict from an even older turn.
    let priorHeading = turns.slice(0, -1).some(part => outsideFences(part.split('\n')).lines.some(line => AUDIT_HEADING.test(line)));
    return auditVerdict(priorHeading ? turn : text);
  }
  if (rest.open) return null;
  let value = heading[1].trimEnd().match(/^(\*\*|)(PASS|FAIL)\1$/)?.[2];
  if (!value) return null;
  let verdict = value === 'PASS' ? 'pass' : 'fail';
  let compatible = verdict === 'pass' ? PASS_RESULT_VALUES : FAIL_RESULT_VALUES;
  for (let line of rest.lines) {
    let marker = line.match(/^[ \t]*(COMPLETION_PROOF|RELEASE_AUTH_PACKET|WORKFLOW_RESULT)[ \t]*:[ \t]*(.*)$/i);
    if (!marker) continue;
    let result = marker[2].trimEnd().toLowerCase();
    if (marker[1].toUpperCase() !== 'WORKFLOW_RESULT') {
      if (result !== verdict) return null;
    } else if (result !== 'completed' && !compatible.includes(result)) return null;
  }
  return verdict;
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
