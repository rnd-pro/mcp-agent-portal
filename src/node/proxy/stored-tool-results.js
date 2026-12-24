// Large and binary parts of a tool result become files of the calling run's card; the answer names path, size, type and
// checksum in their place. A part that cannot be stored stays in the answer.
import { isDeepStrictEqual } from 'node:util';

import { taskScopeOf } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { STORED_FILE_MEGABYTES, tooLargeText } from '../too-large.js';
import { RESULT_KINDS, storeResult } from '../workspace-lifecycle/stored-results.js';

/** Characters of one result an agent gets as text: about 10,000 tokens, as much as the Portal puts into a run's context. */
export const INLINE_TEXT = 40_000;
const LONG_FIELD = 4_000;
const BINARY_FIELD = 1_000;
const INLINE_IMAGE_BYTES = 1024 * 1024;
const TEXT_START = 2_000;
const FIELD_START = 300;
// About what stands in the answer for a stored field.
const STORED_FIELD = 700;
const MIME_LINE = 60;
const LISTED_FILES = 20;
// A string of a valid JSON text, with the colon behind it when it is a key.
const JSON_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/g;

const EXTENSIONS = Object.freeze({
  'application/json': 'json',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/svg+xml': 'svg',
  'image/webp': 'webp',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/plain': 'txt',
});

/**
 * The folder for the results of the calling run, or null: a run of a working role that was started with leave to read it.
 * @param {{verifiedSlug?: string, verifiedScope?: object}|undefined} context the verified caller
 * @param {((cardId: string) => import('../workspace-lifecycle/stored-results.js').ResultsFolder|null)|null|undefined} folderOf
 * @returns {import('../workspace-lifecycle/stored-results.js').ResultsFolder|null}
 */
export function callerResultsFolder(context, folderOf) {
  let scope = context?.verifiedSlug ? taskScopeOf(context.verifiedScope) : null;
  if (!scope?.working || !scope.workItemId) return null;
  let folder = folderOf?.(scope.workItemId) ?? null;
  return folder && scope.folders.some(item => item.path === folder.dir) ? folder : null;
}

/**
 * Tools for a caller whose results may be stored: a client would check the shortened answer against the output schema.
 * @param {any[]} tools
 * @returns {any[]}
 */
export function withoutOutputSchemas(tools) {
  return tools.map(({ outputSchema: _outputSchema, ...tool }) => tool);
}

// Base64 as one string, with the lines of a MIME part, or URL-safe.
function decodedBase64(text) {
  if (text.length < BINARY_FIELD) return null;
  let lines = text.trimEnd().split(/\r?\n/);
  let width = lines[0].length;
  if (lines.length > 1 && (width < MIME_LINE || width % 4
    || lines.some((line, index) => (index < lines.length - 1 ? line.length !== width : line.length > width)))) return null;
  let joined = lines.join('');
  if (/^[0-9a-f]+$/i.test(joined)) return null;
  let standard = joined.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(joined);
  let urlSafe = () => joined.replace(/={1,2}$/, '').length % 4 !== 1 && /^[\w-]+={0,2}$/.test(joined)
    && [/[A-Z]/, /[a-z]/, /\d/].every(kind => kind.test(joined));
  return standard || urlSafe() ? Buffer.from(joined, 'base64') : null;
}

function typeOf(owner) {
  let type = owner?.mimeType ?? owner?.mime_type ?? owner?.contentType;
  return typeof type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type.toLowerCase() : null;
}

function parsed(text) {
  try {
    let value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

// Every string of a JSON value with the object that holds it.
function eachString(value, visit, owner = null) {
  if (typeof value === 'string') visit(value, owner);
  else if (value && typeof value === 'object') {
    for (let item of Object.values(value)) eachString(item, visit, Array.isArray(value) ? null : value);
  }
}

function holdsValue(value, wanted) {
  return isDeepStrictEqual(value, wanted)
    || Boolean(value && typeof value === 'object' && Object.values(value).some(item => holdsValue(item, wanted)));
}

/** One part of an answer that is counted as text: a content item or the structured content. */
class Part {
  /**
   * @param {string} text
   * @param {object} options
   * @param {any} [options.value] the JSON value of the text
   * @param {string} [options.type] media type of the text
   * @param {string} [options.original] what a file of the whole part holds
   * @param {any} [options.item] the content item; the structured content has none
   */
  constructor(text, { value = null, type = 'text/plain', original = text, item = null }) {
    this.text = text;
    this.value = value;
    this.type = type;
    this.original = original;
    this.item = item;
    this.changed = false;
    this.whole = false;
    this.kept = false;
    this.binaries = [];
  }

  // Puts the given texts in place of equal strings. Only the bytes of those strings change: a JSON text that was parsed
  // and written again would lose the digits of a long number.
  replace(texts) {
    if (this.whole) return;
    if (!this.value) {
      if (texts.has(this.text)) this.standsFor(texts.get(this.text));
      return;
    }
    let found = false;
    eachString(this.value, (string) => {
      found ||= texts.has(string);
    });
    if (!found) return;
    try {
      this.text = this.text.replace(JSON_STRING, (literal, colon) => {
        if (colon || literal.length < BINARY_FIELD) return literal;
        let next = texts.get(JSON.parse(literal));
        return next === undefined ? literal : JSON.stringify(next);
      });
    } catch {
      // Too many escapes for one search: the part can still be stored whole.
      return;
    }
    this.value = parsed(this.text);
    this.changed = true;
  }

  standsFor(text) {
    this.text = text;
    this.value = null;
    this.changed = true;
    this.whole = true;
  }

  // The long strings of a JSON text, if the rest of it is short enough to stay.
  longFields() {
    let fields = new Set();
    let taken = 0;
    eachString(this.value, (string) => {
      if (string.length <= LONG_FIELD) return;
      fields.add(string);
      taken += string.length - STORED_FIELD;
    });
    return this.text.length - taken <= INLINE_TEXT ? [...fields] : [];
  }

  contentItem() {
    if (!this.changed) return this.item;
    return this.item.type === 'text' ? {
      ...this.item,
      text: this.text,
    } : {
      type: 'text',
      text: this.text,
    };
  }

  structured() {
    return this.whole ? {
      stored: this.text,
    } : this.value;
  }
}

function mediaOf(item) {
  let source = item?.type === 'resource' ? item.resource : item;
  let data = source?.blob ?? source?.data;
  return typeof data === 'string' ? {
    data,
    type: typeOf(source) ?? 'application/octet-stream',
  } : null;
}

function partOf(item) {
  if (item?.type === 'text') {
    let text = String(item.text ?? '');
    let value = parsed(text);
    return new Part(text, {
      value,
      type: value ? 'application/json' : 'text/plain',
      item,
    });
  }
  if (item?.type === 'resource' && typeof item.resource?.text === 'string') {
    return new Part(item.resource.text, {
      type: typeOf(item.resource) ?? 'text/plain',
      item,
    });
  }
  return new Part(mediaOf(item) ? '' : JSON.stringify(item) ?? '', {
    item,
  });
}

// Whether the structured content only says again what one text of the answer says; a server may put that text into one field.
function repeats(structured, parts) {
  let fields = Object.values(structured);
  return parts.some(({ text, value }) => (value && isDeepStrictEqual(structured, value))
    || (fields.length === 1 && text && (fields[0] === text || (value && isDeepStrictEqual(fields[0], value)))));
}

/** One result on its way to files. */
class ResultStore {
  constructor(tool, folder, result) {
    this.tool = tool.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80) || 'tool';
    this.folder = folder;
    this.stored = new Set();
    this.problems = new Set();
    this.refused = new Set();
    this.content = (result.content ?? []).map(partOf);
    this.structured = result.structuredContent ? new Part(JSON.stringify(result.structuredContent), {
      value: result.structuredContent,
      type: 'application/json',
      // One field per line: the file tools of an agent cut long lines.
      original: JSON.stringify(result.structuredContent, null, 2),
    }) : null;
  }

  get parts() {
    return this.structured ? [...this.content, this.structured] : this.content;
  }

  get length() {
    return this.parts.reduce((sum, part) => sum + part.text.length, 0);
  }

  /**
   * @param {Buffer} bytes
   * @param {string} type
   * @param {string} [start] the first characters of a text
   * @returns {Promise<string|null>} what stands for the content, or null when it has to stay
   */
  async put(bytes, type, start = '') {
    try {
      let file = await storeResult(this.folder, {
        kind: RESULT_KINDS.TOOLS,
        name: hash => `${this.tool}-${hash}.${EXTENSIONS[type] ?? 'bin'}`,
        type,
        bytes,
      });
      this.stored.add(file.path);
      return `[stored as file] ${file.path} (${file.bytes} bytes, ${file.type}, sha256 ${file.sha256})${start ? `\nIt starts with:\n${start}` : ''}`;
    } catch (error) {
      if (error.tooLarge) {
        return tooLargeText({
          what: `A part of the result of ${this.tool} (${bytes.length} bytes)`,
          component: 'the Portal (stored results of a card)',
          limit: `${STORED_FILE_MEGABYTES} MB per file`,
        });
      }
      this.problems.add(error.message);
      return null;
    }
  }

  // A string that cannot be stored stays, and with it every part that holds it.
  keep(string) {
    this.refused.add(string);
    for (let part of this.parts) {
      if (part.text === string) part.kept = true;
      eachString(part.value, (item) => {
        if (item === string) part.kept = true;
      });
    }
  }

  binaryFields() {
    let found = new Map();
    let add = (string, owner) => {
      if (found.has(string)) return;
      let bytes = decodedBase64(string);
      if (bytes) {
        found.set(string, {
          bytes,
          type: typeOf(owner) ?? 'application/octet-stream',
        });
      }
    };
    for (let part of this.parts) {
      if (part.value) eachString(part.value, add);
      else add(part.text, null);
    }
    return found;
  }

  async takeMedia(part) {
    let media = mediaOf(part.item);
    if (!media) return;
    let bytes = Buffer.from(media.data, 'base64');
    if (part.item.type === 'image' && bytes.length <= INLINE_IMAGE_BYTES) return;
    let text = await this.put(bytes, media.type);
    if (text) part.standsFor(text);
  }

  async takeBinaries(found) {
    let texts = new Map();
    for (let [string, { bytes, type }] of found) {
      let text = await this.put(bytes, type);
      if (text) texts.set(string, text);
      else this.keep(string);
    }
    for (let part of this.parts) {
      eachString(part.value, (string) => {
        if (texts.has(string)) part.binaries.push(texts.get(string));
      });
      part.replace(texts);
    }
  }

  // The largest text that is still in the answer, as a file.
  async takeLargest() {
    let texts = this.parts.filter(part => !part.whole && !part.value && part.item?.type !== 'image').map(part => part.text);
    let fields = this.parts.flatMap(part => (part.kept ? [] : part.longFields()));
    let open = [...texts, ...fields].filter(string => string.length > LONG_FIELD && !this.refused.has(string));
    let string = open.reduce((longest, item) => (item.length > longest.length ? item : longest), '');
    if (!string) return this.takeWholeJson();
    let owner = this.parts.find(part => !part.value && part.text === string);
    let text = await this.put(Buffer.from(string), owner?.type ?? 'text/plain', string.slice(0, owner ? TEXT_START : FIELD_START));
    this.refused.add(string);
    if (text) {
      for (let part of this.parts) {
        part.replace(new Map([
          [string, text],
        ]));
      }
    } else {
      this.keep(string);
    }
    return true;
  }

  async takeWholeJson() {
    let [part] = this.parts.filter(item => item.value && !item.kept && item.text.length > LONG_FIELD)
      .sort((one, other) => other.text.length - one.text.length);
    if (!part) return false;
    let { value } = part;
    if (await this.storeWhole(part) && this.structured?.value && !this.structured.kept && holdsValue(this.structured.value, value)) {
      await this.storeWhole(this.structured);
    }
    return true;
  }

  async storeWhole(part) {
    let text = await this.put(Buffer.from(part.original), part.type, part.original.slice(0, TEXT_START));
    if (!text) {
      part.kept = true;
      return false;
    }
    let more = part.binaries.length - LISTED_FILES;
    let files = [...part.binaries.slice(0, LISTED_FILES), ...(more > 0 ? [`and ${more} more in the same folder`] : [])];
    let answer = files.length ? `${text}\nIts binary fields are also files of their own:\n${files.join('\n')}` : text;
    let { original } = part;
    part.standsFor(answer);
    for (let other of this.parts) {
      other.replace(new Map([
        [original, text],
      ]));
    }
    return true;
  }

  // Many short parts: the texts of the answer as one file.
  async takeAll() {
    let texts = this.content.filter(part => part.text);
    if (texts.length < 2 || texts.some(part => part.kept)) return;
    let all = texts.map(part => (part.item.type === 'resource' && !part.changed ? `${part.item.resource.uri}\n${part.text}` : part.text)).join('\n\n');
    let text = await this.put(Buffer.from(all), 'text/plain', all.slice(0, TEXT_START));
    if (!text) return;
    texts[0].standsFor(text);
    this.content = this.content.filter(part => part === texts[0] || !texts.includes(part));
  }

  note() {
    return [
      this.stored.size ? `[Portal] Large or binary parts of this result are files of your card now (${this.stored.size}). Read them there; do not call the tool again for them.` : '',
      ...[...this.problems].map(problem => `[Portal] A large or binary part of this result was not stored as a file: ${problem}. It stands in this answer in full.`),
    ].filter(Boolean).join('\n');
  }
}

/**
 * The result with its binary parts as files and, above the limit of the whole answer, its largest texts too until the
 * rest fits.
 * @param {any} result an MCP tool result
 * @param {string} tool the tool's name at the hub
 * @param {import('../workspace-lifecycle/stored-results.js').ResultsFolder|null} folder null leaves the result as it is
 * @returns {Promise<any>}
 */
export async function storedToolResult(result, tool, folder) {
  if (!folder || !result || typeof result !== 'object') return result;
  let store = new ResultStore(tool, folder, result);
  let binaries = store.binaryFields();
  for (let part of store.content) await store.takeMedia(part);
  if (!binaries.size && store.length <= INLINE_TEXT && !store.note() && !store.content.some(part => part.changed)) return result;
  if (store.structured && repeats(result.structuredContent, store.content)) store.structured = null;
  await store.takeBinaries(binaries);
  while (store.length > INLINE_TEXT && await store.takeLargest());
  if (store.length > INLINE_TEXT) await store.takeAll();
  let { structuredContent: _structuredContent, ...rest } = result;
  let note = store.note();
  return {
    ...rest,
    content: [
      ...store.content.map(part => part.contentItem()),
      ...(note ? [{
        type: 'text',
        text: note,
      }] : []),
    ],
    ...(store.structured ? {
      structuredContent: store.structured.structured(),
    } : {}),
  };
}
