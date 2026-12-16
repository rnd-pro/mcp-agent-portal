const RESULT_LINE_PATTERN = /^[ \t]*WORKFLOW_RESULT:[ \t]*([a-z_]+)/gim;
const PROOF_LINE_PATTERN = /^[ \t]*(?:COMPLETION_PROOF|RELEASE_AUTH_PACKET)[ \t]*:[ \t]*(PASS|FAIL)\b/gim;
const NEXT_STAGE_LINE_PATTERN = /^[ \t]*NEXT_STAGE[ \t]*:[ \t]*([a-z_]+)\b/gim;

/**
 * The result of a run's final answer: the value of its last WORKFLOW_RESULT line. Only a line that starts with the
 * marker counts, so a quotation inside prose or backticks never decides.
 * @param {string|null|undefined} text
 * @returns {string|null}
 */
export function lastWorkflowResult(text) {
  let matches = [...String(text ?? '').matchAll(RESULT_LINE_PATTERN)];
  return matches.length ? matches.at(-1)[1].toLowerCase() : null;
}

/**
 * The verdicts of the proof marker lines (COMPLETION_PROOF, RELEASE_AUTH_PACKET) of a final answer, lower-cased.
 * @param {string|null|undefined} text
 * @returns {string[]}
 */
export function proofLineVerdicts(text) {
  return [...String(text ?? '').matchAll(PROOF_LINE_PATTERN)].map(match => match[1].toLowerCase());
}

/**
 * The stage a final answer asks for with its last NEXT_STAGE line, lower-cased, or null. Only a line that starts
 * with the marker counts.
 * @param {string|null|undefined} text
 * @returns {string|null}
 */
export function nextStageRequest(text) {
  let matches = [...String(text ?? '').matchAll(NEXT_STAGE_LINE_PATTERN)];
  return matches.length ? matches.at(-1)[1].toLowerCase() : null;
}
