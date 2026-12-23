// Delivery of a run's project and platform contexts. The project's own documents have a budget of their own, so a
// context of another project or platform never displaces them; one that is over it is delivered by section: what states
// permissions first, then what matches the task. Whatever is left out is named with a link, and a part that states
// permissions or restrictions is never left out without telling the run.
import { readInOrder } from './document-reads.js';
import { markdownParts } from './markdown-sections.js';
import { documentLink } from './metadata-catalog.js';
import { section, takeBudget } from './skill-delivery.js';

const PERMISSIONS = /permission|restriction|prohibit|forbidden|access rules|разрешен|ограничен|запрет|запрещ|права доступа/i;
const WORD = /[\p{L}\p{N}]{4,}/gu;

/**
 * @typedef {object} ContextDocument
 * @property {string} path
 * @property {string} link
 * @property {string|null} revision
 * @property {string} text
 */

/**
 * @typedef {object} ContextDelivery
 * @property {string[]} parts
 * @property {string[]} loaded
 * @property {string[]} linked
 * @property {Array<{ path: string, omitted: string[] }>} partial documents loaded by section, with the sections left out
 * @property {string[]} notices what a run has to read before acting, because it states permissions and is not loaded
 */

/** @returns {ContextDelivery} */
export function emptyDelivery() {
  return {
    parts: [],
    loaded: [],
    linked: [],
    partial: [],
    notices: [],
  };
}

/**
 * How a run context names a document it does not carry.
 * @param {string} path
 * @param {Map<string, string>|null} catalog the entry point's document ids by path
 * @returns {string}
 */
export function originalLabel(path, catalog) {
  let id = catalog?.get(path);
  return `${path} (read the original${id ? `: ${documentLink(id)}` : ''})`;
}

function words(text) {
  return new Set(String(text).toLowerCase().match(WORD) ?? []);
}

function overlap(taskWords, text) {
  let count = 0;
  for (let word of words(text)) if (taskWords.has(word)) count++;
  return count;
}

function statesPermissions(part) {
  return part.titles.some(title => PERMISSIONS.test(title));
}

/**
 * The sections of a document that fit the budget, in document order.
 * @param {ContextDocument} document
 * @param {import('./skill-delivery.js').BodyBudget} budget
 * @param {Set<string>} taskWords
 * @returns {{ chosen: object[], omitted: object[] }|null} null when it has no sections or none fits
 */
function selectSections(document, budget, taskWords) {
  let parts = markdownParts(document.text);
  if (parts.length < 2) return null;
  let rank = part => {
    if (statesPermissions(part)) return Infinity;
    // A document's opening says what the project is.
    if (part === parts[0]) return Number.MAX_VALUE;
    return 3 * overlap(taskWords, part.titles.join(' ')) + overlap(taskWords, part.text);
  };
  let ranks = new Map(parts.map(part => [
    part,
    rank(part),
  ]));
  let byRank = parts.toSorted((a, b) => (ranks.get(a) === ranks.get(b) ? 0 : ranks.get(b) - ranks.get(a)));
  let chosen = new Set(byRank.filter(part => takeBudget(budget, part.text)));
  if (!chosen.size) return null;
  return {
    chosen: parts.filter(part => chosen.has(part)),
    omitted: parts.filter(part => !chosen.has(part)),
  };
}

function titleOf(part) {
  return part.titles[0] ?? 'opening';
}

function notice(what, document) {
  return `${what} of ${document.path} states permissions or restrictions and is not loaded. Read it before any action it may cover: ${document.link}`;
}

/**
 * @param {ContextDocument} document
 * @param {ContextDelivery} delivery
 */
function linkDocument(document, delivery) {
  delivery.linked.push(document.path);
  let restricted = markdownParts(document.text).filter(statesPermissions);
  if (restricted.length) delivery.notices.push(notice(restricted.map(part => `"${titleOf(part)}"`).join(', '), document));
}

/**
 * The project's own documents, one that is over the budget with its headings: a formatted document has them only in its
 * Markdown export.
 * @param {ContextDocument[]} documents
 * @param {number} limit
 * @param {(path: string, mimeType: 'text/markdown') => Promise<ContextDocument>} readDocument
 * @returns {Promise<ContextDocument[]>}
 */
export function withHeadings(documents, limit, readDocument) {
  return readInOrder(documents, document => (
    document.text.length > limit && markdownParts(document.text).length < 2 ? readDocument(document.path, 'text/markdown') : document
  ));
}

/**
 * @param {object} input
 * @param {ContextDocument[]} input.own the project's workspace documents
 * @param {ContextDocument[]} input.others contexts whose activation rules match
 * @param {import('./skill-delivery.js').BodyBudget} input.ownBudget
 * @param {import('./skill-delivery.js').BodyBudget} input.othersBudget
 * @param {string} input.task text of the task, which ranks the sections
 * @returns {ContextDelivery}
 */
export function deliverContexts({ own, others, ownBudget, othersBudget, task }) {
  let delivery = emptyDelivery();
  let load = (document, text, label = '') => {
    delivery.parts.push(section(`${document.path} rev ${document.revision ?? 'unknown'} (${document.link})${label}`, text));
    delivery.loaded.push(document.path);
  };
  // Whole documents take the budget first, so a long one leaves room for a short one after it.
  let whole = new Set(own.toSorted((a, b) => a.text.length - b.text.length).filter(document => takeBudget(ownBudget, document.text)));
  let taskWords = words(task);
  for (let document of own) {
    if (whole.has(document)) {
      load(document, document.text);
      continue;
    }
    let selection = selectSections(document, ownBudget, taskWords);
    if (!selection) {
      linkDocument(document, delivery);
      continue;
    }
    let omitted = selection.omitted.map(titleOf);
    load(document, [
      ...selection.chosen.map(part => part.text),
      `Sections not loaded, read them in ${document.link} when the task touches them: ${omitted.join('; ')}.`,
    ].join('\n\n'), ', the sections for this task');
    delivery.partial.push({
      path: document.path,
      omitted,
    });
    let restricted = selection.omitted.filter(statesPermissions);
    if (restricted.length) delivery.notices.push(notice(restricted.map(part => `"${titleOf(part)}"`).join(', '), document));
  }
  for (let document of others) {
    if (takeBudget(othersBudget, document.text)) load(document, document.text);
    else linkDocument(document, delivery);
  }
  return delivery;
}
