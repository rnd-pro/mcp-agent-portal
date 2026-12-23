import { setTimeout as wait } from 'node:timers/promises';

import { parseMarkdownFrontmatter } from '../agents/frontmatter.js';
import { createReadLimiter, readInOrder } from './document-reads.js';
import { documentLink, parseMetadataCatalog } from './metadata-catalog.js';
import { resolveMarkdownSections } from './markdown-sections.js';
import { takeBudget } from './skill-delivery.js';

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DOC_URL_RE = /https:\/\/docs\.google\.com\/document\/d\/([\w-]+)/;
const LINK_RE = /\[([^\]]+)\]\((https:\/\/docs\.google\.com\/document\/d\/[\w-]+[^)]*)\)/g;
const PATH_RE = /^[\w.@-]+(?:\/[\w.@-]+)*\.md$/;
const NAMED_DOCUMENT_RE = /(?<![\w./-])(?:skills|workflows|workspace)\/[\w@-]+(?:[./][\w@-]+)*\.md\b/g;
const CACHE_TTL_MS = 5 * 60_000;
const EXPORT_RETRY_BACKOFF_MS = [1000, 3000];
const EXPORT_REQUEST_TIMEOUT_MS = 60_000;
// The Markdown export only adds headings, so a run waits for it briefly and a failed one is left alone for a while.
const HEADINGS_WAIT_MS = 15_000;
const HEADINGS_RETRY_AFTER_MS = 10 * 60_000;
const METADATA_RETRY_BACKOFF_MS = [1000];
const METADATA_REQUEST_TIMEOUT_MS = 10_000;

export class TeamMemoryError extends Error {
  /**
   * @param {string} code failure category, including `unavailable` and `quota_exceeded`
   * @param {string} message
   * @param {{ transient?: boolean }} [options] a failure a retry may clear: a Drive 5xx answer or no answer at all
   */
  constructor(code, message, { transient = false } = {}) {
    super(message);
    this.code = code;
    this.transient = transient;
  }
}

/**
 * The document id of a Google Docs URL or a bare id.
 * @param {string} value
 * @returns {string | null}
 */
export function documentId(value) {
  let text = String(value ?? '').trim();
  let match = text.match(DOC_URL_RE);
  if (match) return match[1];
  return /^[\w-]{20,}$/.test(text) ? text : null;
}

/**
 * The entries of the entry point: Team Memory source paths (`agents/orchestrator.md`) with their Google Docs ids, read
 * from its Markdown export. A path is either the text of a link to its document, or a line of its own followed by the
 * document URL. A path that names several documents has an entry for each.
 * @param {string} markdown
 * @returns {Array<[string, string]>}
 */
function catalogEntries(markdown) {
  /** @type {Array<[string, string]>} */
  let entries = [];
  let add = (path, id) => {
    if (!entries.some(entry => entry[0] === path && entry[1] === id)) entries.push([path, id]);
  };
  let pendingPath = null;
  for (let rawLine of String(markdown).split(/\r?\n/)) {
    let line = rawLine.replace(/\\(.)/g, '$1').trim();
    let linked = false;
    for (let [, text, url] of line.matchAll(LINK_RE)) {
      linked = true;
      let path = text.trim();
      if (PATH_RE.test(path)) add(path, url.match(DOC_URL_RE)[1]);
    }
    if (linked) {
      pendingPath = null;
      continue;
    }
    let url = line.match(DOC_URL_RE);
    if (url && pendingPath) {
      add(pendingPath, url[1]);
      pendingPath = null;
      continue;
    }
    if (PATH_RE.test(line)) pendingPath = line;
    else if (line) pendingPath = null;
  }
  return entries;
}

/**
 * The entry point's catalog, path to document id. The first document of a path counts; `catalogPaths` shows the others.
 * @param {string} markdown
 * @returns {Map<string, string>}
 */
export function parseCatalog(markdown) {
  /** @type {Map<string, string>} */
  let catalog = new Map();
  for (let [path, id] of catalogEntries(markdown)) {
    if (!catalog.has(path)) catalog.set(path, id);
  }
  return catalog;
}

/**
 * The paths of the entry point, repeated for each document they name.
 * @param {string} markdown
 * @returns {string[]}
 */
export function catalogPaths(markdown) {
  return catalogEntries(markdown).map(([path]) => path);
}

/**
 * Catalog path of a skill named in an agent's frontmatter or selected for a run: `skills/<any>/<name>.md` or
 * `skills/<any>/<name>/SKILL.md`, else a workflow `workflows/<any>/<name>.md`.
 * @param {Map<string, string>} catalog
 * @param {string} name
 * @returns {string | null}
 */
export function skillPath(catalog, name) {
  let paths = [...catalog.keys()];
  let matches = (prefix) => paths.find(path => path.startsWith(prefix) && (path.endsWith(`/${name}.md`) || path.endsWith(`/${name}/SKILL.md`)));
  return matches('skills/') ?? matches('workflows/') ?? null;
}

/**
 * @typedef {object} DriveReadOptions
 * @property {(ms: number) => Promise<void>} [sleep] wait before another read
 * @property {number[]} [backoffMs] delays between attempts
 * @property {number} [timeoutMs] one GET, including its response body
 */

/**
 * @param {Response} response
 * @param {string} id
 * @param {'export'|'metadata'} kind
 * @returns {Promise<TeamMemoryError>}
 */
async function driveFailure(response, id, kind) {
  let { status } = response;
  let transient = status >= 500;
  if (status === 429) {
    return new TeamMemoryError('quota_exceeded', 'Google Drive quota exhausted (429).');
  }
  if (kind === 'metadata') {
    let message = `Google Drive could not read the metadata of ${id} (${status}).`;
    return new TeamMemoryError('unavailable', message, { transient });
  }
  let detail = await response.text();
  try {
    detail = JSON.parse(detail).error?.message ?? detail;
  } catch {
    // Drive may return a plain-text error instead of JSON.
  }
  let message = `Google Drive could not export document ${id} (${status}): ${String(detail).slice(0, 200)}`;
  return new TeamMemoryError('unavailable', message, { transient });
}

/**
 * Retry only idempotent reads. One authorization refresh is shared across attempts.
 * @template T
 * @param {object} workspace
 * @param {string} url
 * @param {string} id
 * @param {'export'|'metadata'} kind
 * @param {(response: Response) => Promise<T>} readBody
 * @param {DriveReadOptions} [options]
 * @returns {Promise<T>}
 */
async function readDriveFile(workspace, url, id, kind, readBody, options) {
  let metadata = kind === 'metadata';
  let {
    sleep = wait,
    backoffMs = metadata ? METADATA_RETRY_BACKOFF_MS : EXPORT_RETRY_BACKOFF_MS,
    timeoutMs = metadata ? METADATA_REQUEST_TIMEOUT_MS : EXPORT_REQUEST_TIMEOUT_MS,
  } = options ?? {};
  let refreshed = false;
  let forceRefresh = false;
  let retry = 0;
  while (true) {
    if (!['read', 'write'].includes(workspace.permissions?.agents?.drive)) {
      let message = 'Team Memory requires Google Drive read access for agents.';
      throw new TeamMemoryError('unavailable', message);
    }
    let token = await workspace.account.getAccessToken({ forceRefresh });
    forceRefresh = false;
    let response;
    let failure;
    try {
      response = await workspace.fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return await readBody(response);
      let refresh = response.status === 401 && !refreshed;
      if (refresh || metadata || response.status === 429) await response.body?.cancel();
      if (refresh) {
        refreshed = true;
        forceRefresh = true;
        continue;
      }
      failure = await driveFailure(response, id, kind);
    } catch (error) {
      if (error instanceof TeamMemoryError) throw error;
      if (error instanceof SyntaxError) {
        throw new TeamMemoryError('unavailable', `Google Drive returned invalid metadata for ${id}.`);
      }
      let message = `Google Drive could not be reached for document ${id}: ${error.message}`;
      failure = new TeamMemoryError('unavailable', message, {
        transient: !response || response.ok || response.status >= 500,
      });
    }
    if (!failure.transient) throw failure;
    if (retry >= backoffMs.length) {
      let message = `Google Drive ${kind} of document ${id} failed with a transient error `
        + `after ${retry + 1} attempts: ${failure.message}`;
      throw new TeamMemoryError('unavailable', message, { transient: true });
    }
    await sleep(backoffMs[retry]);
    retry++;
  }
}

/**
 * Read Google Docs as text through the integration's Drive identity and permissions.
 * @param {object} workspace the `googleWorkspace` plugin service
 * @param {DriveReadOptions} [options]
 * @returns {(id: string, mimeType: 'text/plain' | 'text/markdown') => Promise<string>}
 */
export function createWorkspaceDocReader(workspace, options) {
  return async (id, mimeType) => {
    let url = `${DRIVE_FILES_API}/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(mimeType)}`;
    let body = await readDriveFile(workspace, url, id, 'export', response => response.text(), options);
    return body.replace(/^\uFEFF/, '');
  };
}

/**
 * Read Drive metadata for revision checks and folder ancestry.
 * @param {object} workspace the `googleWorkspace` plugin service
 * @param {DriveReadOptions} [options]
 * @returns {(id: string, fields: string) => Promise<object>}
 */
export function createWorkspaceFileMetadataReader(workspace, options) {
  return (id, fields) => {
    let url = `${DRIVE_FILES_API}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}`
      + '&supportsAllDrives=true';
    return readDriveFile(workspace, url, id, 'metadata', response => response.json(), options);
  };
}

/**
 * A missing revision must never be a cache hit, even on a previously authorized document.
 * @param {string} id
 * @param {unknown} value
 * @returns {string}
 */
function requireRevision(id, value) {
  if (typeof value === 'string' && value.trim()) return value;
  if (Number.isSafeInteger(value)) return String(value);
  throw new TeamMemoryError('unavailable', `Google Drive did not provide a revision for ${id}.`);
}

/**
 * @param {object} workspace the `googleWorkspace` plugin service
 * @param {DriveReadOptions} [options]
 * @returns {(id: string) => Promise<string>}
 */
export function createWorkspaceRevisionReader(workspace, options) {
  let metadata = createWorkspaceFileMetadataReader(workspace, options);
  return async id => {
    let meta = await metadata(id, 'version,modifiedTime');
    return requireRevision(id, meta?.version ?? meta?.modifiedTime);
  };
}

/**
 * Team Memory as it lives now: Google Docs are the source of truth, and the entry point document links every
 * document by its source path. Agent definitions (`agents/<slug>.md`) and the skills they name are resolved
 * there and assembled into the agent's prompt like the local agent files were (frontmatter skills first, inline
 * `{{skill:name}}` in place, joined by `---`); an orchestrator also gets the catalog of the other agents.
 *
 * With `readRevision` the document cache is revision-validated: a cached text is reused only while the
 * document's revision is unchanged, so a document edit applies at the next preparation. Without it documents
 * are cached for `ttlMs`. `open()` starts a preparation: it checks each revision once and counts the requests.
 * @param {object} options
 * @param {string} options.entryPoint entry point document URL or id
 * @param {(id: string, mimeType: 'text/plain' | 'text/markdown') => Promise<string>} options.readDocument
 * @param {(id: string) => Promise<string>} [options.readRevision]
 * @param {string} [options.metadataCatalog] metadata catalog document URL or id (activation rules)
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.headingsWaitMs] how long a preparation waits for an optional Markdown export
 * @returns {{ entryId: string, open: Function,
 *   resolveAgent: (slug: string, resolveOptions?: { stageSkills?: string[],
 *     budget?: import('./skill-delivery.js').BodyBudget }) => Promise<object>,
 *   listAgents: () => Promise<string[]>, agentCards: () => Promise<object[]> }}
 */
export function createCloudTeamMemory(options) {
  let { readDocument, readRevision = null, now = Date.now, ttlMs = CACHE_TTL_MS, headingsWaitMs = HEADINGS_WAIT_MS } = options;
  let entryId = documentId(options.entryPoint);
  if (!entryId) throw new TeamMemoryError('not_configured', `The Team Memory entry point "${options.entryPoint}" is not a Google Docs URL or id.`);
  let metadataCatalogId = options.metadataCatalog ? documentId(options.metadataCatalog) : null;
  let scheduleRead = createReadLimiter();
  /** @type {Map<string, { at: number, revision: string|null, value: Promise<string> }>} */
  let cache = new Map();
  /** @type {Map<string, { at: number, revision: string|null }>} documents whose Markdown export failed or was late */
  let failedExports = new Map();

  function open() {
    /** @type {Map<string, Promise<string|null>>} */
    let revisions = new Map();
    let stats = {
      revisionChecks: 0,
      exports: 0,
      cacheHits: 0,
      bytes: 0,
    };
    /** @type {Map<string, { id: string, revision: string|null }|null>} */
    let used = new Map();

    /**
     * @param {string} id
     * @returns {Promise<string|null>}
     */
    function revisionOf(id) {
      if (!readRevision) return Promise.resolve(null);
      if (!revisions.has(id)) {
        stats.revisionChecks += 1;
        revisions.set(id, scheduleRead(async () => requireRevision(id, await readRevision(id))));
      }
      return revisions.get(id);
    }

    /**
     * @param {string} id
     * @param {'text/plain'|'text/markdown'} mimeType
     * @param {string} label
     * @returns {Promise<string>}
     */
    async function text(id, mimeType, label) {
      // Reserve the access record in request order, regardless of completion order.
      if (label && !used.has(label)) used.set(label, null);
      let key = `${id}:${mimeType}`;
      let revision = await revisionOf(id);
      let entry = cache.get(key);
      let fresh = entry && (readRevision ? entry.revision === revision : now() - entry.at < ttlMs);
      if (fresh) {
        stats.cacheHits += 1;
      } else {
        stats.exports += 1;
        let value = scheduleRead(() => readDocument(id, mimeType));
        entry = {
          at: now(),
          revision,
          value,
        };
        cache.set(key, entry);
        value.catch(() => {
          if (cache.get(key) === entry) cache.delete(key);
        });
      }
      let body = await entry.value;
      if (!fresh) stats.bytes += body.length;
      if (label) used.set(label, { id, revision });
      return body;
    }

    let entryValue = null;
    let catalogValue = null;
    function entryPoint() {
      entryValue ??= text(entryId, 'text/markdown', 'entry-point');
      return entryValue;
    }
    function catalog() {
      catalogValue ??= entryPoint().then(parseCatalog);
      return catalogValue;
    }

    /** @param {string} path @param {'text/plain'|'text/markdown'} [mimeType] */
    async function documentByPath(path, mimeType = 'text/plain') {
      let id = (await catalog()).get(path);
      if (!id) throw new TeamMemoryError(path.startsWith('agents/') ? 'agent_not_found' : 'skill_not_found', `Team Memory has no document for ${path}.`);
      return {
        path,
        id,
        link: documentLink(id),
        text: await text(id, mimeType, path),
        revision: (await revisionOf(id)),
      };
    }

    /**
     * The Markdown export of a document, which keeps the headings of a formatted one. A late answer is still cached for
     * the next preparation.
     * @param {string} path
     */
    async function markdownByPath(path) {
      let id = (await catalog()).get(path);
      let revision = id ? await revisionOf(id) : null;
      let failed = failedExports.get(id);
      if (failed && failed.revision === revision && now() - failed.at < HEADINGS_RETRY_AFTER_MS) {
        throw new TeamMemoryError('unavailable', 'its Markdown export failed recently.');
      }
      let timer;
      let late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new TeamMemoryError('unavailable', `no Markdown export within ${headingsWaitMs} ms.`)), headingsWaitMs);
      });
      let read = documentByPath(path, 'text/markdown').then((document) => {
        failedExports.delete(id);
        return document;
      });
      try {
        return await Promise.race([read, late]);
      } catch (error) {
        failedExports.set(id, {
          at: now(),
          revision,
        });
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    async function skillDocument(name) {
      let path = skillPath(await catalog(), name);
      if (!path) throw new TeamMemoryError('skill_not_found', `Team Memory has no skill "${name}".`);
      return documentByPath(path);
    }

    async function agentDefinition(slug) {
      let raw = (await documentByPath(`agents/${slug}.md`)).text;
      let parsed = parseMarkdownFrontmatter(raw) ?? {
        meta: {},
        body: raw.trim(),
      };
      let { meta, body } = parsed;
      return {
        slug: meta.name || slug,
        description: meta.description || '',
        role: meta.role || 'executor',
        resourceGroup: meta.resource_group || meta.resourceGroup || meta.group || null,
        skills: Array.isArray(meta.skills) ? meta.skills : [],
        body,
      };
    }

    async function agentSlugs() {
      return [...(await catalog()).keys()]
        .map(path => path.match(/^agents\/([^/]+)\.md$/)?.[1])
        .filter(Boolean);
    }

    /**
     * @param {string} excludeSlug
     * @returns {Promise<string>}
     */
    async function agentCatalog(excludeSlug) {
      let peers = (await agentSlugs()).filter(slug => slug !== excludeSlug);
      let agents = await readInOrder(peers, agentDefinition);
      let lines = agents.map((agent, index) => {
        let group = agent.resourceGroup ? `, group: ${agent.resourceGroup}` : '';
        return `- **${peers[index]}** (${agent.role}${group}): ${agent.description}`;
      });
      return lines.length ? `[Available Agents]\n${lines.join('\n')}` : '';
    }

    return {
      catalog,
      paths: async () => catalogPaths(await entryPoint()),
      documentByPath,
      markdownByPath,
      skillDocument,

      /**
       * Resolve only sections whose catalog documents the caller may read.
       * @param {string[]} references
       * @param {object} options
       * @param {(document: { path: string, id: string }) => Promise<boolean>} options.authorize
       * @returns {Promise<{ sections: import('./markdown-sections.js').ResolvedSection[],
       *   issues: Array<{ reference: string, reason: string }> }>}
       */
      async resolveSections(references, { authorize }) {
        // Section reads must pair the exported content with its own verified revision.
        async function verifiedExport(id) {
          if (!readRevision) throw new TeamMemoryError('unavailable', 'A document revision is required.');
          let before = requireRevision(id, await scheduleRead(() => readRevision(id)));
          let body = await scheduleRead(() => readDocument(id, 'text/markdown'));
          let after = requireRevision(id, await scheduleRead(() => readRevision(id)));
          if (before !== after) throw new TeamMemoryError('revision_changed', 'The document changed during export.');
          return { text: body, revision: after };
        }
        let currentCatalog = parseCatalog((await verifiedExport(entryId)).text);
        return resolveMarkdownSections(references, {
          authorize: async path => {
            let id = currentCatalog.get(path);
            return id && await authorize({ path, id }) ? id : null;
          },
          read: async (id, path) => {
            let document = await verifiedExport(id);
            used.set(path, { id, revision: document.revision });
            return document;
          },
        });
      },

      /** Entries of the metadata catalog, or null when no metadata catalog is configured. */
      async metadataCatalog() {
        if (!metadataCatalogId) return null;
        return parseMetadataCatalog(await text(metadataCatalogId, 'text/markdown', 'metadata-catalog'));
      },

      /**
       * An agent with its assembled prompt. The prompt lists the role's own skills, then the work stage's skills, then
       * the agent body. The stage skills (the run's mandatory and selected skills) are delivered as full bodies outside
       * the body budget. The budget covers the role's own skills and the skills referenced from the body; a body that
       * does not fit it is linked instead, and its name is returned in `linked`. `named` holds the paths of the skills and
       * workflows that the body names, Team Memory has and the prompt does not already carry or link.
       * @param {string} slug
       * @param {object} [options]
       * @param {string[]} [options.stageSkills]
       * @param {import('./skill-delivery.js').BodyBudget} [options.budget]
       */
      async resolveAgent(slug, { stageSkills = [], budget = { left: Infinity } } = {}) {
        let { body, ...agent } = await agentDefinition(slug);
        agent.skills = [...new Set([...agent.skills, ...stageSkills])];
        let linked = [];
        let bodies = new Map();
        async function skillPart(name, { required = false } = {}) {
          if (bodies.has(name)) return bodies.get(name);
          let document = await skillDocument(name);
          let text = document.text.trim();
          let fits = required || takeBudget(budget, text);
          if (!fits) linked.push(name);
          let part = fits ? text : `Skill "${name}" is over the body budget; read the original: ${document.link}`;
          bodies.set(name, part);
          return part;
        }
        for (let name of new Set(stageSkills)) await skillPart(name, { required: true });
        let parts = [];
        for (let name of agent.skills) parts.push(await skillPart(name));
        for (let [, name] of body.matchAll(/\{\{skill:([\w][\w-]*)\}\}/g)) await skillPart(name);
        parts.push(body.replace(/\{\{skill:([\w][\w-]*)\}\}/g, (_, name) => bodies.get(name)));
        let prompt = parts.join('\n\n---\n\n');
        if (agent.role === 'orchestrator') {
          let others = await agentCatalog(agent.slug);
          if (others) prompt += `\n\n${others}`;
        }
        let documents = await catalog();
        let carried = new Set([...bodies.keys()].map(name => skillPath(documents, name)));
        let named = [...new Set(body.match(NAMED_DOCUMENT_RE) ?? [])]
          .filter(path => documents.has(path) && !carried.has(path) && !/\/(?:context|focus)\.md$/.test(path));
        return {
          ...agent,
          prompt,
          linked,
          named,
        };
      },

      /** Revision of a Team Memory document by its source path, or null when the path is not in Team Memory. */
      async revisionByPath(sourcePath) {
        let id = (await catalog()).get(sourcePath);
        return id ? revisionOf(id) : null;
      },

      listAgents: agentSlugs,

      /** Documents this preparation used, by source path, with their revisions. */
      used: () => Object.fromEntries([...used].filter(([, document]) => document)),
      stats: () => ({
        ...stats,
      }),
    };
  }

  return {
    entryId,
    open,
    /**
     * Read agent headers from the index if the metadata catalog only covers skills.
     * @returns {Promise<object[]>}
     */
    async agentCards() {
      let session = open();
      let entries = await session.metadataCatalog();
      let agents = entries?.filter(entry => /^agents\/[a-z0-9][a-z0-9_-]*\.md$/i.test(entry.path)) ?? [];
      if (!agents.length) {
        agents = await readInOrder(await session.listAgents(), async slug => {
          let path = `agents/${slug}.md`;
          let { text } = await session.documentByPath(path);
          return { ...parseMarkdownFrontmatter(text)?.meta, path };
        });
      }
      return agents.map(meta => {
        let slug = meta.path.slice('agents/'.length, -'.md'.length);
        return {
          slug,
          name: meta.name || slug,
          description: meta.description || '',
          role: meta.role || 'executor',
          color: meta.color || '#666',
          icon: meta.icon || 'smart_toy',
          resourceGroup: meta.resource_group || meta.resourceGroup || meta.group || null,
        };
      });
    },

    /**
     * An agent with its assembled prompt (one preparation).
     * @param {string} slug
     * @param {object} [options]
     * @param {string[]} [options.stageSkills]
     * @returns {Promise<{ slug: string, description: string, role: string, resourceGroup: string | null, skills: string[], prompt: string }>}
     */
    resolveAgent: (slug, resolveOptions) => open().resolveAgent(slug, resolveOptions),

    /** Slugs of the agents the entry point lists. */
    listAgents: () => open().listAgents(),
  };
}
