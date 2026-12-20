/**
 * @typedef {{ path: string, section: string }} SectionReference
 * @typedef {{ path: string, section: string, id: string, revision: string,
 *   text: string, links: string[] }} ResolvedSection
 */

const REFERENCE = /^tm:([\w.@-]+(?:\/[\w.@-]+)*\.md)#([a-z0-9][a-z0-9-]*)$/;
const LINK = /(?<![!\\])\[[^\]\n]+\]\((tm:[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;
const MAX_SECTIONS = 64;

// Preserve line positions while excluding fenced examples from Markdown structure.
function visibleLines(markdown) {
  let lines = String(markdown ?? '').split(/\r?\n/);
  let fence = null;
  return lines.map(line => {
    let marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = null;
      }
      return '';
    }
    if (marker && (marker[1][0] !== '`' || !marker[2].includes('`'))) {
      fence = marker[1];
      return '';
    }
    return line;
  });
}

/**
 * Parse a catalog path and a stable heading anchor. Paths are never filesystem paths.
 * @param {string} reference
 * @returns {SectionReference|null}
 */
export function parseSectionReference(reference) {
  let match = REFERENCE.exec(String(reference ?? ''));
  if (!match || match[1].split('/').some(part => part === '.' || part === '..')) return null;
  return { path: match[1], section: match[2] };
}

/**
 * References in Markdown link order, with duplicates removed.
 * @param {string} markdown
 * @returns {string[]}
 */
export function sectionLinks(markdown) {
  let text = visibleLines(markdown).join('\n').replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ');
  return [...new Set([...text.matchAll(LINK)]
    .map(match => match[1]).filter(reference => parseSectionReference(reference)))];
}

function headingAnchor(title) {
  let explicit = title.match(/\s+\{#([a-z0-9][a-z0-9-]*)\}$/);
  if (explicit) return explicit[1];
  return title.toLowerCase().replace(/[^a-z0-9\s-]/g, '').trim().replace(/[\s-]+/g, '-');
}

/**
 * Select a Markdown heading and its descendants. Ambiguous anchors are refused.
 * Fenced code is excluded from heading detection.
 * @param {string} markdown
 * @param {string} anchor
 * @param {number} [level]
 * @returns {string|null}
 */
export function markdownSection(markdown, anchor, level = null) {
  let lines = String(markdown ?? '').split(/\r?\n/);
  let visible = visibleLines(markdown);
  let headings = [];
  for (let index = 0; index < visible.length; index++) {
    let line = visible[index];
    let match = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (match) headings.push({ index, level: match[1].length, anchor: headingAnchor(match[2]) });
  }
  let matches = headings.filter(heading => heading.anchor === anchor && (!level || heading.level === level));
  if (matches.length !== 1) return null;
  let start = matches[0];
  let end = headings.find(heading => heading.index > start.index && heading.level <= start.level);
  return lines.slice(start.index, end?.index ?? lines.length).join('\n').trim();
}

/**
 * Resolve requested sections once per reference. Authorization precedes every document read.
 * Links are returned as references and never followed automatically.
 * @param {string[]} references
 * @param {object} options
 * @param {(id: string, path: string) => Promise<{ text: string, revision: string }>} options.read
 * @param {(path: string) => Promise<string|null>} options.authorize authorized document ID
 * @returns {Promise<{ sections: ResolvedSection[], issues: Array<{ reference: string, reason: string }> }>}
 */
export async function resolveMarkdownSections(references, { read, authorize }) {
  let pending = [...references];
  let seen = new Set();
  let documents = new Map();
  let delivered = new Set();
  let sections = [];
  let issues = [];
  while (pending.length && seen.size < MAX_SECTIONS) {
    let reference = pending.shift();
    if (seen.has(reference)) continue;
    seen.add(reference);
    let parsed = parseSectionReference(reference);
    if (!parsed) {
      issues.push({ reference, reason: 'invalid_reference' });
      continue;
    }
    try {
      let id = await authorize(parsed.path);
      if (!id) {
        issues.push({ reference, reason: 'access_denied' });
        continue;
      }
      if (!documents.has(id)) documents.set(id, await read(id, parsed.path));
      let document = documents.get(id);
      let key = `${id}#${parsed.section}`;
      if (delivered.has(key)) continue;
      let text = markdownSection(document.text, parsed.section);
      if (!text) {
        issues.push({ reference, reason: 'section_missing_or_ambiguous' });
        continue;
      }
      let links = sectionLinks(text);
      delivered.add(key);
      sections.push({ ...parsed, id, revision: document.revision, text, links });
    } catch (error) {
      issues.push({ reference, reason: error?.code ?? 'document_unavailable' });
    }
  }
  if (pending.some(reference => !seen.has(reference))) {
    issues.push({ reference: '', reason: 'section_limit' });
  }
  return { sections, issues };
}
