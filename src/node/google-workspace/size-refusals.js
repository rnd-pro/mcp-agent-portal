// A Google file above a limit: which component refused it, its limit and the way that is open.
import { tooLargeText } from '../too-large.js';

const STATED_LIMIT = /\b(\d+(?:[.,]\d+)?)\s*(bytes|[KMG]i?B)\b/i;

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
    pattern: /\b(?:payload|content|response|request entity|file|document|result|output|body)\b[^.\n]{0,40}\btoo (?:large|big)\b|\bexceed(?:s|ed)?\b[^.\n]{0,40}\b(?:size|bytes?|[KMG]i?B)\b|\bmaximum\b[^.\n]{0,20}\bsize\b/i,
    component: 'the Google Workspace connector (the hosted MCP server)',
    limit: null,
  },
];
const TOO_LARGE_STATUS = 413;

/**
 * @param {string} message what the refused call answered
 * @param {{fileId?: string|null, status?: number}} [call]
 * @returns {string|null} null when the refusal is not about size
 */
export function sizeRefusal(message, { fileId = null, status } = {}) {
  let source = COMPONENTS.find(({ pattern }) => pattern.test(message)) ?? (status === TOO_LARGE_STATUS ? COMPONENTS.at(-1) : null);
  if (!source) return null;
  let text = tooLargeText({
    what: fileId ? `Google file ${fileId}` : 'The Google file',
    component: source.component,
    limit: source.limit ?? STATED_LIMIT.exec(message)?.[0] ?? null,
  });
  return `${text}\nIts answer: ${message.slice(0, 300)}`;
}
