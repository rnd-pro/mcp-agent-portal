// The sentence by which the owner allows a task to end without a separate acceptance. It is read from the tracker row, which
// only the owner writes, and never from the card. Only a whole sentence in one of the forms below counts.
import { outsideFences } from '../workflow-run-markers.js';

const FORMS = '(?:no (?:separate )?owner acceptance is required|(?:separate )?owner acceptance: not required)';
const WAIVER = new RegExp(`^${FORMS}\\.?$`, 'i');
// The same words with something before or after them in the sentence.
const PARTIAL = new RegExp(`\\b${FORMS}`, 'i');
// A sentence that goes on with the one before it, most often with an exception.
const LIMITS = /^(?:except\w*|unless|only|but|however|though|although|if|until|when|while|provided|otherwise|apart from|other than|as long as)\b/i;
// Another word about the acceptance of the owner contradicts the waiver or limits it.
const DEMANDS = [
  /\bowner\b/i,
  /\b(?:accept\w*|approv\w*|review\w*|confirm\w*|sign\w*[- ]?off)\b/i,
];
const ACCEPTANCE_NEEDED = /\bacceptance\b.*\b(?:required|needed|necessary|mandatory)\b/i;
// "This applies to the texts only." limits the sentence before it, too.
const LIMITED_REFERENCE = /^(?:this|that|it)\b.*\b(?:only|except|unless|if|until|when|not)\b/i;
const QUOTE_LIMIT = 120;
const ABBREVIATION = /\b(e\.g|i\.e|etc|vs)\./gi;

// A line break ends a sentence only after a full stop, or around a line that holds nothing but the waiver.
function linesJoined(lines) {
  return lines.map((line, index) => {
    let isAlone = WAIVER.test(line) && !/^\p{Ll}/u.test(lines[index + 1] ?? '');
    return isAlone && !line.endsWith('.') ? `${line}.` : line;
  }).join(' ');
}

function sentencesOf(text) {
  let lines = outsideFences(String(text ?? '').split(/\r?\n/)).lines
    .map(line => line.trim().replace(/^(?:[-*\u2022]|\d+[.)])\s+/, '').replace(/\s+/g, ' '));
  let paragraphs = [[]];
  for (let line of lines) {
    let current = paragraphs.at(-1);
    if (line) current.push(line);
    // A line that announces something goes on after an empty line.
    else if (current.length && !/[,:;]$/.test(current.at(-1))) paragraphs.push([]);
  }
  return paragraphs.flatMap(paragraph => linesJoined(paragraph).replace(ABBREVIATION, '$1')
    .split(/(?<=(?<!\.)[.!?])\s+/)).filter(Boolean);
}

/**
 * @param {string} sentence
 * @returns {boolean} whether the sentence speaks about an acceptance by the owner
 */
function speaksOfAcceptance(sentence) {
  return DEMANDS.every(pattern => pattern.test(sentence)) || ACCEPTANCE_NEEDED.test(sentence);
}

/**
 * @param {object} row the current texts of the tracker row
 * @param {string[]} row.stating the description and the context fields: the owner writes the sentence there
 * @param {string[]} [row.others] the other input of the task, which can only contradict it
 * @returns {{sentence: string|null, problem: string|null}} the sentence of the owner, or why one that is there does not count
 */
export function ownerWaiver({ stating, others = [] }) {
  let texts = stating.map(sentencesOf);
  let refused = (what, sentence) => ({
    sentence: null,
    problem: `${what}: "${sentence.slice(0, QUOTE_LIMIT)}"`,
  });
  let all = texts.flat();
  let sentence = all.find(item => WAIVER.test(item)) ?? null;
  let partial = all.find(item => PARTIAL.test(item) && !WAIVER.test(item));
  if (partial) return refused('the sentence that no owner acceptance is required is limited or part of another one', partial);
  if (!sentence) return {
    sentence,
    problem: null,
  };
  let limit = texts.flatMap(sentences => sentences.filter((sentence, index) => index > 0
    && WAIVER.test(sentences[index - 1]) && (LIMITS.test(sentence) || LIMITED_REFERENCE.test(sentence))));
  if (limit.length) return refused('the sentence that no owner acceptance is required is limited by the next one', limit[0]);
  let demand = [...all, ...others.flatMap(sentencesOf)].find(item => !WAIVER.test(item) && speaksOfAcceptance(item));
  return demand ? refused('another sentence of the row contradicts that no owner acceptance is required', demand) : {
    sentence,
    problem: null,
  };
}

/**
 * @param {object} options the row fields of a dispatcher (board-dispatcher.js)
 * @param {string[]} options.contextFields
 * @param {Record<string, string>} options.cardFields
 * @param {string[]|null} options.inputFields a column the queue writes is none of them and never the word of the owner
 * @param {string} options.stageField
 * @returns {(task: import('./tracker-rows.js').TrackerTask) => {stating: string[], others: string[]}} what the row says now
 */
export function createRowTexts({ contextFields, cardFields, inputFields, stageField }) {
  let names = contextFields.filter(name => name !== stageField && (!inputFields || inputFields.includes(name)));
  let textOf = (task, name) => String(task.fields?.[name] ?? '');
  return task => ({
    stating: [task.description ?? textOf(task, 'description'), ...names.map(name => textOf(task, name))],
    others: [task.title ?? '', ...Object.values(cardFields).filter(Boolean).map(name => textOf(task, name))],
  });
}
