// Which strings of a tool result are binary data in base64.
import { isUtf8 } from 'node:buffer';

// A shorter string can be a word, an id or a token.
const LONG_TEXT = 1_000;
// The fields that hold the content of a file in the answers of the connected servers.
const CONTENT_FIELDS = new Set([
  'content',
  'contents',
  'data',
  'body',
  'blob',
  'bytes',
  'base64',
  'base64Content',
]);
const MIME_LINE = 60;
const SIGNATURE_BYTES = 16;
// `declared`: the media types whose files always start so.
const SIGNATURES = [
  {
    pattern: /^%PDF-/,
    type: 'application/pdf',
    declared: /^application\/pdf$/,
  },
  {
    pattern: /^PK\x03\x04/,
    type: 'application/zip',
    declared: /^application\/(?:zip$|vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.)/,
  },
  {
    pattern: /^\x89PNG\r\n/,
    type: 'image/png',
    declared: /^image\/png$/,
  },
  {
    pattern: /^\xff\xd8\xff/,
    type: 'image/jpeg',
    declared: /^image\/jpe?g$/,
  },
  {
    pattern: /^GIF8[79]a/,
    type: 'image/gif',
    declared: /^image\/gif$/,
  },
  {
    pattern: /^RIFF[^]{4}WEBP/,
    type: 'image/webp',
    declared: /^image\/webp$/,
  },
  {
    pattern: /^\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1/,
    type: 'application/octet-stream',
    declared: /^application\/(?:msword|vnd\.ms-(?:excel|powerpoint))$/,
  },
  {
    // Gzip, MP4, WAV and MP3.
    pattern: /^(?:\x1f\x8b\x08|[^]{4}ftyp|RIFF[^]{4}WAVE|ID3[\x02-\x04])/,
    type: 'application/octet-stream',
  },
];
// A field of such a type usually holds the text itself.
const TEXT_TYPE = /^text\/|[/+](?:json|xml|yaml|x-yaml|javascript|markdown|svg)\b/;
// A document of Google itself has no bytes: its content is text.
const NATIVE_TYPE = /^application\/vnd\.google-apps\./;

// The bytes of a string that can be base64: one string, the lines of a MIME part, or URL-safe.
function base64Bytes(text) {
  let lines = text.trimEnd().split(/\r?\n/);
  let width = lines[0].length;
  if (lines.length > 1 && (width < MIME_LINE || width % 4
    || lines.some((line, index) => (index < lines.length - 1 ? line.length !== width : line.length > width)))) return null;
  let joined = lines.join('');
  if (/^[0-9a-f]+$/i.test(joined)) return null;
  let standard = joined.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(joined);
  let urlSafe = () => joined.replace(/={1,2}$/, '').length % 4 !== 1 && /^[\w-]+={0,2}$/.test(joined);
  return standard || urlSafe() ? Buffer.from(joined, 'base64') : null;
}

function isReadable(bytes) {
  return isUtf8(bytes) && !bytes.some(byte => byte < 9 || (byte > 13 && byte < 32));
}

// Whether the object that holds a long string says that it is binary data.
function saysBinary(key, owner) {
  if (/base64|blob|bytes/i.test(key ?? '')) return true;
  if (!/^(?:content|contents|data|body)$/i.test(key ?? '')) return false;
  let type = typeOf(owner);
  return /^base64$/i.test(owner?.encoding ?? '') || Boolean(type && !TEXT_TYPE.test(type));
}

// Whether a short string is the content of a file that its object describes.
function isFileContent(start, owner) {
  let type = typeOf(owner);
  let isDescribed = /^base64$/i.test(owner?.encoding ?? '') || Boolean(type && !TEXT_TYPE.test(type) && !NATIVE_TYPE.test(type));
  let expected = SIGNATURES.find(({ declared }) => type && declared?.test(type));
  return isDescribed && (!expected || expected.pattern.test(start));
}

/**
 * Whether a string counts as binary only in the field that says so: the same short text can be a name elsewhere.
 * @param {string} text
 * @returns {boolean}
 */
export function countsByField(text) {
  return text.length < LONG_TEXT;
}

/**
 * The bytes of a string that is base64 of binary data, or null. Names, tokens and checksums use the characters of base64
 * too. So a short string counts only as the content of a file that its object describes; a long one when its object says
 * so or when it decodes to a known kind of file or to readable text.
 * @param {string} text
 * @param {string|null} [key]
 * @param {any} [owner] the object that holds the string under `key`
 * @returns {{bytes: Buffer, type: string}|null}
 */
export function binaryOf(text, key = null, owner = null) {
  let isLong = !countsByField(text);
  if (!isLong && !CONTENT_FIELDS.has(key)) return null;
  let bytes = base64Bytes(text);
  if (!bytes) return null;
  let start = bytes.toString('latin1', 0, SIGNATURE_BYTES);
  let known = SIGNATURES.find(({ pattern }) => pattern.test(start))?.type ?? (isReadable(bytes) ? 'text/plain' : null);
  return (isLong ? known || saysBinary(key, owner) : isFileContent(start, owner)) ? {
    bytes,
    type: typeOf(owner) ?? known ?? 'application/octet-stream',
  } : null;
}

/**
 * @param {any} owner
 * @returns {string|null} the media type an object names
 */
export function typeOf(owner) {
  let type = owner?.mimeType ?? owner?.mime_type ?? owner?.contentType;
  return typeof type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type.toLowerCase() : null;
}
