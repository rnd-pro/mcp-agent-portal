import { answerTurns } from '../run-answer-turns.js';

function progressPrefaceLine(line = '') {
  let lower = String(line || '').trim().toLowerCase();
  return /\bi(?:'|\u2019)ll\b|\bi will\b|\bi(?:'|\u2019)m\b|\bi am\b/.test(lower);
}

function hasPendingProgressIntent(text = '') {
  let normalized = String(text || '').replace(/\s+/g, ' ').toLowerCase();
  return [
    /\bi(?:'|\u2019)ll\s+(?:collect|classify|pull|read|stop|use|verify|check|finalize|wait|locate)\b/,
    /\bi will\s+(?:collect|classify|pull|read|stop|use|verify|check|finalize|wait|locate)\b/,
    /\bi(?:'|\u2019)m\s+(?:now\s+)?(?:reading|checking|switching|giving|collecting|pulling)\b/,
    /\bi(?:'|\u2019)m\s+checking\b/,
    /\bone more interval\b/,
    /\bstill\s+(?:running|slow|not yielding|hung)\b/,
  ].some(pattern => pattern.test(normalized));
}

function closureHeadingLine(line = '') {
  let value = String(line || '').trim();
  return /^#{1,6}\s+\S/.test(value) || /^\*\*[^*]+\*\*$/.test(value);
}

function stripProgressPreface(body = '') {
  if (!/\bWORKFLOW_RESULT\s*:/i.test(body)) return body;
  // An earlier turn of the run can hold the report, so nothing is a preface.
  if (answerTurns(body).length > 1) return body;
  let lines = String(body || '').split(/\r?\n/);
  let firstClosureIndex = lines.findIndex((line, index) => {
    if (!closureHeadingLine(line)) return false;
    return lines.slice(index).some(item => /\bWORKFLOW_RESULT\s*:/i.test(item));
  });
  if (firstClosureIndex <= 0) return body;
  let prefix = lines.slice(0, firstClosureIndex);
  let progressLineCount = prefix.filter(progressPrefaceLine).length;
  if (progressLineCount < 2 || !hasPendingProgressIntent(prefix.join('\n'))) return body;
  return lines.slice(firstClosureIndex).join('\n').trim();
}

/**
 * Extracts the final agent answer from a task's text: the failure section when the run failed, otherwise the text
 * after the response heading, without tool, error and stats sections or a progress preface.
 * @param {string} [text]
 * @returns {string}
 */
export function extractFinalAgentResponse(text = '') {
  let body = text || '';
  let failureIdx = body.search(/## (?:\[ERR\]|⚠️)?\s*Agent Failed/i);
  if (failureIdx >= 0) {
    body = body.substring(failureIdx).trim();
    let statsIdx = body.search(/\n+(?:---\n+)?## Stats/i);
    if (statsIdx > 0) {
      body = body.substring(0, statsIdx).trim();
    }
    return body.replace(/\n+---\n+/g, '\n\n').trim();
  }

  let startIdx = body.indexOf('## Agent Response');
  if (startIdx >= 0) {
    body = body.substring(startIdx + '## Agent Response'.length).trim();
  }
  let endIdx = body.search(/(?:^|\n+)(?:(?:---\n+)?(?:## Tools Used|## Errors|## Stats))/i);
  if (endIdx >= 0) {
    body = body.substring(0, endIdx).trim();
  }
  return stripProgressPreface(body);
}

const NO_ANSWER = 'The run ended without an answer.';

/**
 * What the chat keeps as the answer of an ended run: its final answer, else what it said before its end, with the
 * failure or the missing answer named after it.
 * @param {object} end
 * @param {string} end.text the result text; of a failed run, its failure
 * @param {string|null} [end.response] the final answer of the structured result
 * @param {string} [end.said] the last text the chat has of the run
 * @param {boolean} [end.failed]
 * @returns {string}
 */
export function endedRunAnswer({ text, response = null, said = '', failed = false }) {
  let answer = failed || response !== null && !response.trim() ? '' : extractFinalAgentResponse(text);
  if (answer) return answer;
  let note = failed ? text || 'Task failed.' : NO_ANSWER;
  let kept = (response?.trim() || said).trimEnd();
  return !kept || kept.endsWith(note) ? kept || note : `${kept}\n\n${note}`;
}
