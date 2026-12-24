// A Google file above a limit: which component refused it, its limit and the way that is open.
import { tooLargeText } from '../too-large.js';

const BYTES = String.raw`\d+(?:[.,]\d+)?\s*(?:bytes|[KMG]i?B)\b`;
// What a size limit of a file or an answer can be about. A page size, a font size or the length of a name is none.
const SUBJECT = String.raw`\b(?:payload|content|response|request entity|file|document|result|output|body|attachment)`;
const NEAR = String.raw`(?:[^.\n]|\.\d){0,60}`;
const SIZE_GIVEN = String.raw`(?:\s+(?:(?:is|of|has)\s+)?${BYTES}|\s+\(${BYTES}\))`;
const EXCEEDS = String.raw`,?(?:\s+(?:which|that|and))?\s+exceed(?:s|ed|ing)?\b`;
const TOO_LARGE = new RegExp([
  String.raw`${SUBJECT}(?:\s+size)?(?:\s+(?:is|was))?\s+too (?:large|big)\b`,
  String.raw`${SUBJECT}(?:\s+(?:size|length))?${SIZE_GIVEN}${EXCEEDS}`,
  String.raw`${SUBJECT}(?:\s+(?:size|length))?${EXCEEDS}${NEAR}(?<![\d.,])${BYTES}`,
  // A bare number behind it is not a size in bytes.
  String.raw`${SUBJECT}${EXCEEDS}\s+(?:the\s+)?(?:maximum|max|allowed|permitted)(?:\s+(?:allowed|permitted|supported))?\s+size\b(?!\s*(?:of|is|[:=])?\s*\d)`,
  String.raw`${SUBJECT}\s+size\s+exceed(?:s|ed)\b`,
  String.raw`\bexceed(?:s|ed)\s+(?:the\s+)?(?:maximum|max|allowed)\s+(?:allowed\s+)?(?:payload|content|response|file|document|body|attachment)\s+size\b`,
].join('|'), 'i');
// Only a number that the text itself calls the limit.
const STATED_LIMITS = [
  new RegExp(String.raw`\b(?:maximum|max|limit)(?:\s+(?:allowed|file|content|response|payload|body|document|size|limit))*(?:\s+(?:of|is))?\s*[:=]?\s*(${BYTES})`, 'gi'),
  new RegExp(String.raw`(?<![\d.,])(${BYTES})\s+(?:size\s+)?limit\b`, 'gi'),
];

// The first match counts: Google's own reason may arrive inside an answer of the connector.
const COMPONENTS = [
  {
    pattern: /exportSizeLimitExceeded|too large to be exported/i,
    component: 'the Google API (export of Docs, Sheets and Slides)',
    limit: '10 MB',
  },
  {
    pattern: /fileSizeLimitExceeded|uploadTooLarge/i,
    component: 'the Google API',
    limit: null,
  },
  {
    pattern: TOO_LARGE,
    // A full storage is not a file above a limit.
    except: /\bquota\b/i,
    component: 'the Google Workspace connector (the hosted MCP server)',
    limit: null,
  },
];
const TOO_LARGE_STATUS = 413;

function statedLimit(message) {
  let limits = new Set(STATED_LIMITS.flatMap(pattern => [...message.matchAll(pattern)].map(match => match[1])));
  return limits.size === 1 ? [...limits][0] : null;
}

/**
 * @param {string} message what the refused call answered
 * @param {{fileId?: string|null, status?: number}} [call]
 * @returns {string|null} null when the refusal is not about size
 */
export function sizeRefusal(message, { fileId = null, status } = {}) {
  let source = COMPONENTS.find(({ pattern, except }) => pattern.test(message) && !except?.test(message))
    ?? (status === TOO_LARGE_STATUS ? COMPONENTS.at(-1) : null);
  if (!source) return null;
  let text = tooLargeText({
    what: fileId ? `Google file ${fileId}` : 'The Google file',
    component: source.component,
    limit: source.limit ?? statedLimit(message),
  });
  return `${text}\nIts answer: ${message.slice(0, 300)}`;
}
