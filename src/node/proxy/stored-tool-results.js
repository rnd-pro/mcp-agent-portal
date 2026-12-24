// Large and binary parts of a tool result become files of the calling run's card; the answer names path, size, type and
// checksum in their place. A part that cannot be stored stays in the answer.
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

function decodedBase64(text) {
  if (text.length < BINARY_FIELD || text.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text) || /^[0-9a-f]+$/i.test(text)) return null;
  return Buffer.from(text, 'base64');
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

function resultLength(result) {
  let texts = (result.content ?? []).map(item => item?.type === 'text' ? String(item.text ?? '').length : 0);
  let structured = result.structuredContent ? JSON.stringify(result.structuredContent).length : 0;
  return Math.max(texts.reduce((sum, length) => sum + length, 0), structured);
}

/** One result on its way to files. */
class ResultStore {
  constructor(tool, folder) {
    this.tool = tool.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80) || 'tool';
    this.folder = folder;
    this.stored = new Set();
    this.problems = new Set();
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

  // The value with its binary fields and, in a long result, its long text fields as files.
  async field(value, owner, long) {
    if (typeof value === 'string') {
      let bytes = decodedBase64(value);
      if (bytes) return await this.put(bytes, typeOf(owner) ?? 'application/octet-stream') ?? value;
      if (!long || value.length <= LONG_FIELD) return value;
      return await this.put(Buffer.from(value), 'text/plain', value.slice(0, FIELD_START)) ?? value;
    }
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      let items = [];
      for (let item of value) items.push(await this.field(item, null, long));
      return items;
    }
    let entries = [];
    for (let [key, item] of Object.entries(value)) entries.push([key, await this.field(item, value, long)]);
    return Object.fromEntries(entries);
  }

  async json(value, long) {
    let next = await this.field(value, null, long);
    if (JSON.stringify(next).length <= INLINE_TEXT) return next;
    // One field per line: the file tools of an agent cut long lines.
    let text = JSON.stringify(next, null, 2);
    return await this.put(Buffer.from(text), 'application/json', text.slice(0, TEXT_START)) ?? next;
  }

  async text(item, long) {
    let text = String(item.text ?? '');
    let value = parsed(text);
    if (value) {
      let next = await this.json(value, long);
      let same = JSON.stringify(next) === JSON.stringify(value);
      if (same) return item;
      return {
        ...item,
        text: typeof next === 'string' ? next : JSON.stringify(next),
      };
    }
    let bytes = decodedBase64(text);
    let replaced = null;
    if (bytes) replaced = await this.put(bytes, 'application/octet-stream');
    else if (text.length > INLINE_TEXT || (long && text.length > LONG_FIELD)) replaced = await this.put(Buffer.from(text), 'text/plain', text.slice(0, TEXT_START));
    return replaced ? {
      ...item,
      text: replaced,
    } : item;
  }

  async item(item, long) {
    if (item?.type === 'text') return this.text(item, long);
    let source = item?.type === 'resource' ? item.resource : item;
    let data = source?.blob ?? source?.data;
    if (item?.type === 'resource' && typeof source?.text === 'string' && source.text.length > INLINE_TEXT) {
      let text = await this.put(Buffer.from(source.text), typeOf(source) ?? 'text/plain', source.text.slice(0, TEXT_START));
      return text ? {
        type: 'text',
        text,
      } : item;
    }
    if (typeof data !== 'string') return item;
    let bytes = Buffer.from(data, 'base64');
    if (item.type === 'image' && bytes.length <= INLINE_IMAGE_BYTES) return item;
    let text = await this.put(bytes, typeOf(source) ?? 'application/octet-stream');
    return text ? {
      type: 'text',
      text,
    } : item;
  }

  note() {
    return [
      this.stored.size ? `[Portal] Large or binary parts of this result are files of your card now (${this.stored.size}). Read them there; do not call the tool again for them.` : '',
      ...[...this.problems].map(problem => `[Portal] A large or binary part of this result was not stored as a file: ${problem}. It stands in this answer in full.`),
    ].filter(Boolean).join('\n');
  }
}

/**
 * @param {any} result an MCP tool result
 * @param {string} tool the tool's name at the hub
 * @param {import('../workspace-lifecycle/stored-results.js').ResultsFolder|null} folder null leaves the result as it is
 * @returns {Promise<any>}
 */
export async function storedToolResult(result, tool, folder) {
  if (!folder || !result || typeof result !== 'object') return result;
  let store = new ResultStore(tool, folder);
  let long = resultLength(result) > INLINE_TEXT;
  let content = [];
  for (let item of result.content ?? []) content.push(await store.item(item, long));
  let structuredContent = result.structuredContent ? await store.json(result.structuredContent, long) : undefined;
  let note = store.note();
  if (!note && !content.some((item, index) => item !== result.content[index])) return result;
  return {
    ...result,
    content: [
      ...content,
      ...(note ? [{
        type: 'text',
        text: note,
      }] : []),
    ],
    ...(structuredContent === undefined ? {} : {
      structuredContent: typeof structuredContent === 'string' ? {
        stored: structuredContent,
      } : structuredContent,
    }),
  };
}
