// Delivery of a run's project and platform contexts. The project's own documents have a budget of their own, so a
// context of another project or platform never displaces them; one that is over it is delivered by section: what states
// permissions and the working profile first, then what matches the task. Whatever is left out is named with a link, and a part that states
// permissions or restrictions is never left out without telling the run.
import { markdownParts } from './markdown-sections.js';
import { documentLink } from './metadata-catalog.js';
import { section, takeBudget } from './skill-delivery.js';

// Titles in English, Russian and Ukrainian. A title in other words is not recognised; the run is then told so.
const PERMISSIONS = /permission|restriction|prohibit|forbidden|access rules|\bsafety\b|\bnever\b|\bmust not\b|\bdo not\b|разрешен|ограничен|запрет|запрещ|права доступа|безопасност|дозв[оі]л|обмежен|заборон|безпек/i;
// A Markdown export ends with the document's images as data.
const IMAGE_DATA = /^\[image\d+\]:\s*<data:[^>]*>[ \t]*$/gm;
// Next to an own document cut to sections, a later one is loaded whole only up to this part of the budget.
const WHOLE_BESIDE_SECTIONS = 1 / 4;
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
 * @property {string[]} notices documents not loaded whole whose permissions the run did not get, or whose
 *   permissions were not recognised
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

function hasWorkingProfile(part) {
  return part.titles.some(title => /^(?:working profile|рабочий профиль|робочий профіль)(?:$|\s|[·:—-])/iu
    .test(title.replace(/[*_]/g, '').trim()));
}

/**
 * A document with its headings: a formatted one has them only in its Markdown export. An export that cannot be read
 * leaves the text as it is, because the document is not mandatory in full.
 * @param {ContextDocument} document
 * @param {(path: string) => Promise<ContextDocument>} readMarkdown
 * @returns {Promise<ContextDocument>}
 */
async function withHeadings(document, readMarkdown) {
  let partCount = text => markdownParts(text).length;
  if (partCount(document.text) > 2) return document;
  try {
    let exported = await readMarkdown(document.path);
    let text = exported.text.replace(IMAGE_DATA, '').trim();
    return partCount(text) > partCount(document.text) ? {
      ...document,
      text,
    } : document;
  } catch (error) {
    console.warn(`[team-memory] ${document.path} is delivered without its headings: ${error.message}`);
    return document;
  }
}

/**
 * The sections of a document that fit the budget, in document order.
 * @param {ContextDocument} document
 * @param {import('./skill-delivery.js').BodyBudget} budget
 * @param {Set<string>} taskWords
 * @returns {{ chosen: object[], omitted: object[] }} nothing chosen when it has no sections or none fits
 */
function selectSections(document, budget, taskWords) {
  let parts = markdownParts(document.text);
  if (parts.length < 2) {
    return {
      chosen: [],
      omitted: parts,
    };
  }
  let rank = part => {
    if (statesPermissions(part)) return Infinity;
    if (hasWorkingProfile(part)) return Number.MAX_VALUE;
    // A document's opening says what the project is.
    if (part === parts[0]) return Number.MAX_SAFE_INTEGER;
    return 3 * overlap(taskWords, part.titles.join(' ')) + overlap(taskWords, part.text);
  };
  let ranks = new Map(parts.map(part => [
    part,
    rank(part),
  ]));
  let byRank = parts.toSorted((a, b) => (ranks.get(a) === ranks.get(b) ? 0 : ranks.get(b) - ranks.get(a)));
  let chosen = new Set(byRank.filter(part => takeBudget(budget, part.text)));
  return {
    chosen: parts.filter(part => chosen.has(part)),
    omitted: parts.filter(part => !chosen.has(part)),
  };
}

function titleOf(part) {
  return part.titles[0] ?? 'opening';
}

/**
 * What a run is told about the permissions of a document it does not get whole.
 * @param {ContextDocument} document
 * @param {object[]} omitted its parts that are not loaded
 * @returns {string|null} null when every recognised permission section is loaded
 */
function permissionNotice(document, omitted) {
  let restricted = omitted.filter(statesPermissions);
  if (restricted.length) {
    return `${restricted.map(part => `"${titleOf(part)}"`).join(', ')} of ${document.path} states permissions or restrictions and is not loaded. Read it before any action it may cover: ${document.link}`;
  }
  if (markdownParts(document.text).some(statesPermissions)) return null;
  return `${document.path} is not loaded in full and no section of it was recognised as rules or permissions, so its rules were not checked. Read them in the original before any action they may cover: ${document.link}`;
}

/**
 * The own documents that are loaded whole. They come in order of importance, so an earlier one takes the budget first; when
 * it has to be cut to sections, only a short later one is still loaded whole beside it.
 * @param {ContextDocument[]} own
 * @param {import('./skill-delivery.js').BodyBudget} budget
 * @returns {Set<ContextDocument>}
 */
function wholeDocuments(own, budget) {
  let short = budget.left * WHOLE_BESIDE_SECTIONS;
  let whole = new Set();
  for (let document of own) {
    let isAllowed = whole.size === own.indexOf(document) || document.text.length <= short;
    if (isAllowed && takeBudget(budget, document.text)) whole.add(document);
  }
  return whole;
}

/**
 * @param {object} input
 * @param {ContextDocument[]} input.own the project's workspace documents, the most important first
 * @param {ContextDocument[]} input.others contexts whose activation rules match
 * @param {ContextDocument[]} [input.references] contexts a skill refers to, already named to the run as not loaded
 * @param {import('./skill-delivery.js').BodyBudget} input.ownBudget
 * @param {import('./skill-delivery.js').BodyBudget} input.othersBudget
 * @param {string} input.task text of the task, which ranks the sections
 * @param {(path: string) => Promise<ContextDocument>} input.readMarkdown
 * @returns {Promise<ContextDelivery>}
 */
export async function deliverContexts({ own, others, references = [], ownBudget, othersBudget, task, readMarkdown }) {
  let delivery = emptyDelivery();
  let load = (document, text, label = '') => {
    delivery.parts.push(section(`${document.path} rev ${document.revision ?? 'unknown'} (${document.link})${label}`, text));
    delivery.loaded.push(document.path);
  };
  let tell = (document, omitted) => {
    let notice = permissionNotice(document, omitted);
    if (notice && !delivery.notices.includes(notice)) delivery.notices.push(notice);
  };
  let whole = wholeDocuments(own, ownBudget);
  let taskWords = words(task);
  for (let item of own) {
    if (whole.has(item)) {
      load(item, item.text);
      continue;
    }
    let document = await withHeadings(item, readMarkdown);
    let { chosen, omitted } = selectSections(document, ownBudget, taskWords);
    if (omitted.some(hasWorkingProfile)) {
      delivery.notices.push(`${document.path} Working Profile is not loaded. Read it before choosing the environment: ${document.link}`);
    }
    let text = chosen.map(part => part.text).join('\n\n');
    if (chosen.length && !omitted.length) {
      load(document, text);
      continue;
    }
    if (chosen.length) {
      let titles = omitted.map(titleOf);
      load(document, `${text}\n\nSections not loaded, read them in ${document.link} when the task touches them: ${titles.join('; ')}.`, ', the sections for this task');
      delivery.partial.push({
        path: document.path,
        omitted: titles,
      });
    } else {
      delivery.linked.push(document.path);
    }
    tell(document, omitted);
  }
  for (let document of others) {
    if (takeBudget(othersBudget, document.text)) {
      load(document, document.text);
      continue;
    }
    delivery.linked.push(document.path);
    references = [
      ...references,
      document,
    ];
  }
  for (let item of references) {
    if (delivery.loaded.includes(item.path)) continue;
    let document = await withHeadings(item, readMarkdown);
    tell(document, markdownParts(document.text));
  }
  return delivery;
}
