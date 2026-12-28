// A run can end several turns: a finished background task gives the agent another one after its report.
// Agent Pool returns the text of every turn in order with this line between them (its src/runner/run-answer.js).
export const ANSWER_TURN_SEPARATOR = '--- next turn of the same run ---';

const TURN_BREAK = `\n\n${ANSWER_TURN_SEPARATOR}\n\n`;
const CONTROL_LINE_PATTERN = /^[ \t]*(?:WORKFLOW_RESULT|WORKFLOW_RETURN|COMPLETION_PROOF|RELEASE_AUTH_PACKET|ESCALATION_[A-Z]+|WAIT_FOR|NEXT_STAGE)[ \t]*:/im;
// Models decorate this line as Markdown: bold, code or a list item. The placeholder of the instruction is no reason.
export const CONTINUE_RUNS_PATTERN = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?([*_`]*)CONTINUE_RUNS[*_`]*[ \t]*:[*_`]*[ \t]*([^\s<*_`].*)$/im;

/**
 * The texts of a final answer's turns, oldest first.
 * @param {string|null|undefined} text
 * @returns {string[]}
 */
export function answerTurns(text) {
  return String(text ?? '').split(TURN_BREAK);
}

/**
 * The turn whose control markers decide: the last one that states any, else the last turn. Markers of different
 * turns are never combined, so a closing remark keeps the report's decision and a newer decision replaces it.
 * @param {string|null|undefined} text
 * @returns {string}
 */
export function decidingTurn(text) {
  let turns = answerTurns(text);
  return turns.findLast(turn => CONTROL_LINE_PATTERN.test(turn) || CONTINUE_RUNS_PATTERN.test(turn)) ?? turns.at(-1);
}

/**
 * A text to put between the lines `<<<` and `>>>`: a line that holds nothing but such a marker is broken up, so it cannot
 * close the quote. Every other line, also one with a marker inside code, and the length stay as they are.
 * @param {string} text
 * @returns {string}
 */
export function quotedText(text) {
  return text.replace(/^[^\S\r\n]*(?:<<<|>>>)[^\S\r\n]*$/gm, line => line.replace('<<<', '< <').replace('>>>', '> >'));
}

/**
 * A final answer cut to a size limit. The newest turns stay whole and the oldest one that does not fit keeps its
 * start, so neither a short closing remark nor long interim turns push the report out. One turn keeps its start.
 * @param {string|null|undefined} text
 * @param {number} limit
 * @returns {string}
 */
export function boundedAnswer(text, limit) {
  let value = String(text ?? '');
  if (value.length <= limit) return value;
  let kept = '';
  for (let turn of answerTurns(value).reverse()) {
    let room = limit - (kept ? kept.length + TURN_BREAK.length : 0);
    if (room <= 0) break;
    kept = kept ? turn.slice(0, room) + TURN_BREAK + kept : turn.slice(0, room);
    if (turn.length > room) break;
  }
  return kept;
}

/**
 * A text that ends as a sentence, so another one can follow it.
 * @param {string} text
 * @returns {string}
 */
export function sentence(text) {
  let whole = text.trimEnd();
  return /[.!?…]$/.test(whole) ? whole : `${whole}.`;
}
