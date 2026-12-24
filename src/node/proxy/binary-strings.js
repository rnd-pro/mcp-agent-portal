// Which strings of a tool result are binary data in base64.
import { isUtf8 } from 'node:buffer';

// From this length on, a string is also binary when it decodes to readable text.
const LONG_TEXT = 1_000;
// A shorter one without padding can be a word.
const LONGEST_WORD = 23;
const MIME_LINE = 60;
const SIGNATURE_BYTES = 16;
const SIGNATURES = [
  {
    pattern: /^%PDF-/,
    type: 'application/pdf',
  },
  {
    pattern: /^PK\x03\x04/,
    type: 'application/zip',
  },
  {
    pattern: /^\x89PNG\r\n/,
    type: 'image/png',
  },
  {
    pattern: /^\xff\xd8\xff/,
    type: 'image/jpeg',
  },
  {
    pattern: /^GIF8[79]a/,
    type: 'image/gif',
  },
  {
    pattern: /^RIFF[^]{4}WEBP/,
    type: 'image/webp',
  },
  {
    // Gzip, an older office file, MP4, WAV and MP3.
    pattern: /^(?:\x1f\x8b\x08|\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1|[^]{4}ftyp|RIFF[^]{4}WAVE|ID3[\x02-\x04])/,
    type: 'application/octet-stream',
  },
];
// A field of such a type usually holds the text itself.
const TEXT_TYPE = /^text\/|[/+](?:json|xml|yaml|x-yaml|javascript|markdown|svg)\b/;
// A field that says something about binary data, and is none itself.
const NO_CONTENT_KEY = /hash|sha|md5|crc|sum|digest|signature|etag|token|cursor|key|name|path|count|size|length|ids?$/i;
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

// Whether the object that holds a string says that it is binary data.
function saysBinary(key, owner) {
  if (/base64|blob|bytes/i.test(key ?? '')) return true;
  if (!/^(?:content|contents|data|body)$/i.test(key ?? '')) return false;
  let type = typeOf(owner);
  return /^base64$/i.test(owner?.encoding ?? '') || Boolean(type && !TEXT_TYPE.test(type));
}

// Whether a short string that its object calls binary can be meant as such: the field may name a checksum or an id, and
// its value may be one word.
function isShortBinary(text, key, owner) {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text) && (text.endsWith('=') || text.length > LONGEST_WORD)
    && !NO_CONTENT_KEY.test(key ?? '') && !NATIVE_TYPE.test(typeOf(owner) ?? '') && saysBinary(key, owner);
}

/**
 * The bytes of a string that is base64, or null. Names, paths and checksums use the characters of base64 too. So a string
 * counts as binary only when its object says so, or when it decodes to a known kind of file or, if it is long, to
 * readable text.
 * @param {string} text
 * @param {string|null} [key]
 * @param {any} [owner] the object that holds the string under `key`
 * @returns {{bytes: Buffer, type: string}|null}
 */
export function binaryOf(text, key = null, owner = null) {
  let bytes = base64Bytes(text);
  if (!bytes) return null;
  let start = bytes.toString('latin1', 0, SIGNATURE_BYTES);
  let known = SIGNATURES.find(({ pattern }) => pattern.test(start))?.type ?? null;
  let isLong = text.length >= LONG_TEXT;
  if (!known && isLong && isReadable(bytes)) known = 'text/plain';
  return known || (isLong ? saysBinary(key, owner) : isShortBinary(text, key, owner)) ? {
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
