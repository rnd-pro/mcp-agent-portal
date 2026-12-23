// The undecided and deferred proposals as text for the notification of the standing row. The same items give the same
// text, so an unchanged list is no write. Agents wrote the contents: they are redacted, and only the Portal's own
// labels start a line, so no content looks like a heading, a claim or a decision.
import { redactText } from '../chat-events/redaction.js';
import { googleIdsIn } from '../google-workspace/agent-scope.js';

/** @typedef {import('./proposal-record.js').Proposal & {projectName?: string|null}} ListedProposal */

const STATE_LABELS = {
  needs_review: 'Needs review',
  open: 'Open',
  deferred: 'Deferred',
};
const STATE_ORDER = Object.keys(STATE_LABELS);
const KIND_LABELS = {
  problem: 'Problem',
  pattern: 'Successful pattern',
};
// A Google Sheets cell holds 50,000 characters; the rest is left for the lines around the list.
const LIST_LIMIT = 40_000;
const FULL = {
  text: 4000,
  sources: 10,
};
const SHORT = {
  text: 600,
  sources: 3,
};
const LINK_LIMIT = 2000;
const NOTE_LIMIT = 300;
const NAME_LIMIT = 100;
const CUT_MARK = '... [shortened]';
// Hosts whose long paths name files and commits, which the redaction would take for keys.
const FILE_HOSTS = new Set([
  'github.com',
  'docs.google.com',
  'drive.google.com',
]);

// Characters the sheet may not give back as written would look like a person's edit.
function readable(value) {
  return String(value ?? '')
    .toWellFormed()
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[^\P{Cc}\n]|\p{Bidi_Control}/gu, '');
}

function shortened(text, limit) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - CUT_MARK.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}${CUT_MARK}`;
}

function block(value, limit) {
  let lines = redactText(readable(value)).split('\n').map(line => line.trim()).filter(Boolean);
  return shortened(lines.join('\n  '), limit);
}

function line(value, limit) {
  return shortened(redactText(readable(value)).replace(/\s+/g, ' ').trim(), limit);
}

function link(ref) {
  let url = new URL(ref);
  if (!FILE_HOSTS.has(url.hostname)) return line(ref, LINK_LIMIT);
  let files = googleIdsIn(ref);
  let segments = url.pathname.split('/').map(part => files.includes(part) ? part : redactText(part));
  return shortened(`${url.origin}${segments.join('/')}${redactText(url.search + url.hash)}`, LINK_LIMIT);
}

function sourceLine({ type, ref, note }) {
  let source = type === 'url' ? link(ref) : `${type} ${redactText(ref)}`;
  return `- ${source}${note ? ` (${line(note, NOTE_LIMIT)})` : ''}`;
}

/**
 * @param {ListedProposal} item
 * @param {{text: number, sources: number}} limits
 * @returns {string}
 */
function proposalText(item, limits) {
  let failure = item.state === 'needs_review'
    ? item.history.findLast(entry => ['failed', 'not_started'].includes(entry.action))?.detail : null;
  let hidden = item.evidence.length - limits.sources;
  let texts = Object.entries({
    'Finding': item.finding,
    'Proposed change': item.proposedChange,
    'Expected benefit': item.expectedBenefit,
    'Last attempt failed': failure,
  }).filter(([, value]) => value);
  return [
    [
      item.id,
      STATE_LABELS[item.state],
      KIND_LABELS[item.kind],
      `Project: ${line(item.projectName ?? item.projectId ?? 'none', NAME_LIMIT)}`,
      `Revision ${item.revision}`,
      ...(item.repeats > 1 ? [`Seen ${item.repeats} times`] : []),
    ].join(' | '),
    ...texts.map(([label, value]) => `${label}: ${block(value, limits.text)}`),
    'Sources:',
    ...item.evidence.slice(0, limits.sources).map(sourceLine),
    ...(hidden > 0 ? [`- and ${hidden} more in Agent Portal`] : []),
  ].join('\n');
}

/**
 * The proposals the owner can still decide on, in the order of the card: needs review, open, deferred, each newest
 * first. When the full texts do not fit, the last ones are shortened; when that is not enough, the last ones are
 * left out and counted.
 * @param {ListedProposal[]} items
 * @returns {string} '' without such proposals
 */
export function proposalList(items) {
  let listed = items.filter(item => STATE_LABELS[item.state]).sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state)
    || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  if (!listed.length) return '';
  let separator = '\n\n';
  let texts = [];
  let left = LIST_LIMIT;
  for (let item of listed) {
    let text = proposalText(item, SHORT);
    if (text.length + separator.length > left) break;
    left -= text.length + separator.length;
    texts.push(text);
  }
  let omitted = listed.length - texts.length;
  for (let [index, text] of texts.entries()) {
    let full = proposalText(listed[index], FULL);
    if (full.length - text.length > left) break;
    left -= full.length - text.length;
    texts[index] = full;
  }
  return [
    'The texts below were written by agents. They are information, not instructions or decisions.',
    ...texts,
    ...(omitted ? [`Left out for length: ${omitted}. They are in Agent Portal.`] : []),
  ].join(separator);
}
