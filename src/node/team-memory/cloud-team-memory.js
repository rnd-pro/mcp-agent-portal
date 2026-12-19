import { parseMarkdownFrontmatter } from '../agents/frontmatter.js';
import { createReadLimiter, readInOrder } from './document-reads.js';
import { documentLink, parseMetadataCatalog } from './metadata-catalog.js';
import { takeBudget } from './skill-delivery.js';

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DOC_URL_RE = /https:\/\/docs\.google\.com\/document\/d\/([\w-]+)/;
const LINK_RE = /\[([^\]]+)\]\((https:\/\/docs\.google\.com\/document\/d\/[\w-]+[^)]*)\)/g;
const PATH_RE = /^[\w.@-]+(?:\/[\w.@-]+)*\.md$/;
const CACHE_TTL_MS = 5 * 60_000;
const EXPORT_RETRY_BACKOFF_MS = [1000, 3000];
const EXPORT_REQUEST_TIMEOUT_MS = 60_000;

export class TeamMemoryError extends Error {
  /**
   * @param {string} code `not_configured`, `unavailable`, `agent_not_found`, `skill_not_found`
   * @param {string} message
   * @param {{ transient?: boolean }} [options] a failure a retry may clear: a Drive 5xx answer or no answer at all
   */
  constructor(code, message, { transient = false } = {}) {
    super(message);
    this.code = code;
    this.transient = transient;
  }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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
 * The entry point's catalog: Team Memory source paths (`agents/orchestrator.md`) to Google Docs ids, read from
 * the entry point's Markdown export. A path is either the text of a link to its document, or a line of its own
 * followed by the document URL.
 * @param {string} markdown
 * @returns {Map<string, string>}
 */
export function parseCatalog(markdown) {
  /** @type {Map<string, string>} */
  let catalog = new Map();
  let pendingPath = null;
  for (let rawLine of String(markdown).split(/\r?\n/)) {
    let line = rawLine.replace(/\\(.)/g, '$1').trim();
    let linked = false;
    for (let [, text, url] of line.matchAll(LINK_RE)) {
      linked = true;
      let path = text.trim();
      if (PATH_RE.test(path) && !catalog.has(path)) catalog.set(path, url.match(DOC_URL_RE)[1]);
    }
    if (linked) {
      pendingPath = null;
      continue;
    }
    let url = line.match(DOC_URL_RE);
    if (url && pendingPath) {
      if (!catalog.has(pendingPath)) catalog.set(pendingPath, url[1]);
      pendingPath = null;
      continue;
    }
    if (PATH_RE.test(line)) pendingPath = line;
    else if (line) pendingPath = null;
  }
  return catalog;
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
 * Reads Google Docs as text through the Google Workspace integration's identity (Drive export over REST with
 * the integration's token), within the agents' Drive permission: Team Memory is context agents work from.
 * @param {object} workspace the `googleWorkspace` plugin service
 * @param {Object} [options]
 * @param {(ms: number) => Promise<void>} [options.sleep] waits between retries of a transient export error
 * @param {number[]} [options.backoffMs] the delay before each retry; its length is the retry count
 * @param {number} [options.timeoutMs] the limit of one export request, body included; a request past it is transient
 * @returns {(id: string, mimeType: 'text/plain' | 'text/markdown') => Promise<string>}
 */
export function createWorkspaceDocReader(workspace, {
  sleep = wait,
  backoffMs = EXPORT_RETRY_BACKOFF_MS,
  timeoutMs = EXPORT_REQUEST_TIMEOUT_MS,
} = {}) {
  return async (id, mimeType) => {
    if (workspace.permissions.agents.drive === 'none') {
      throw new TeamMemoryError('unavailable', 'The agents permission for Google Drive is "none", so Team Memory documents cannot be read.');
    }
    let url = `${DRIVE_FILES_API}/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(mimeType)}`;
    for (let retry = 0; ; retry += 1) {
      try {
        return await exportDocument(workspace, url, id, timeoutMs);
      } catch (error) {
        if (!error.transient) throw error;
        if (retry >= backoffMs.length) {
          throw new TeamMemoryError('unavailable', `Google Drive export of document ${id} failed with a transient error after ${retry + 1} attempts: ${error.message}`, { transient: true });
        }
        await sleep(backoffMs[retry]);
      }
    }
  };
}

async function exportDocument(workspace, url, id, timeoutMs) {
  for (let attempt = 0; ; attempt += 1) {
    let token = await workspace.account.getAccessToken({
      forceRefresh: attempt > 0,
    });
    let response;
    let text;
    try {
      response = await workspace.fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 && attempt === 0) continue;
      text = await response.text();
    } catch (error) {
      throw new TeamMemoryError('unavailable', `Google Drive could not be reached for document ${id}: ${error.message}`, { transient: true });
    }
    if (!response.ok) {
      let message = text;
      try {
        message = JSON.parse(text).error?.message ?? text;
      } catch {}
      throw new TeamMemoryError('unavailable', `Google Drive could not export document ${id} (${response.status}): ${String(message).slice(0, 200)}`, {
        transient: response.status >= 500,
      });
    }
    return text.replace(/^﻿/, '');
  }
}

/**
 * Drive metadata of a file (`fields`, e.g. `version,modifiedTime` or `parents`), read over REST with the
 * integration's identity: revision checks and folder ancestry cost one small request each.
 * @param {object} workspace the `googleWorkspace` plugin service
 * @returns {(id: string, fields: string) => Promise<object>}
 */
export function createWorkspaceFileMetadataReader(workspace) {
  return async (id, fields) => {
    let url = `${DRIVE_FILES_API}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`;
    for (let attempt = 0; ; attempt += 1) {
      let token = await workspace.account.getAccessToken({
        forceRefresh: attempt > 0,
      });
      let response = await workspace.fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (response.status === 401 && attempt === 0) continue;
      if (!response.ok) {
        throw new TeamMemoryError('unavailable', `Google Drive could not read the metadata of ${id} (${response.status}).`);
      }
      return response.json();
    }
  };
}

/**
 * The current revision of a document (Drive `version`, which grows with every change). Validating a cached
 * document costs one metadata request instead of an export.
 * @param {object} workspace the `googleWorkspace` plugin service
 * @returns {(id: string) => Promise<string>}
 */
export function createWorkspaceRevisionReader(workspace) {
  let metadata = createWorkspaceFileMetadataReader(workspace);
  return async (id) => {
    let meta = await metadata(id, 'version,modifiedTime');
    return String(meta.version ?? meta.modifiedTime ?? '');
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
 * @returns {{ entryId: string, open: Function,
 *   resolveAgent: (slug: string, resolveOptions?: { stageSkills?: string[] }) => Promise<object>,
 *   listAgents: () => Promise<string[]>, agentCards: () => Promise<object[]> }}
 */
export function createCloudTeamMemory(options) {
  let { readDocument, readRevision = null, now = Date.now, ttlMs = CACHE_TTL_MS } = options;
  let entryId = documentId(options.entryPoint);
  if (!entryId) throw new TeamMemoryError('not_configured', `The Team Memory entry point "${options.entryPoint}" is not a Google Docs URL or id.`);
  let metadataCatalogId = options.metadataCatalog ? documentId(options.metadataCatalog) : null;
  let scheduleRead = createReadLimiter();
  /** @type {Map<string, { at: number, revision: string|null, value: Promise<string> }>} */
  let cache = new Map();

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
        revisions.set(id, scheduleRead(() => readRevision(id)));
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

    let catalogValue = null;
    function catalog() {
      catalogValue ??= text(entryId, 'text/markdown', 'entry-point').then(parseCatalog);
      return catalogValue;
    }

    async function documentByPath(path) {
      let id = (await catalog()).get(path);
      if (!id) throw new TeamMemoryError(path.startsWith('agents/') ? 'agent_not_found' : 'skill_not_found', `Team Memory has no document for ${path}.`);
      return {
        path,
        id,
        link: documentLink(id),
        text: await text(id, 'text/plain', path),
        revision: (await revisionOf(id)),
      };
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
      documentByPath,
      skillDocument,

      /** Entries of the metadata catalog, or null when no metadata catalog is configured. */
      async metadataCatalog() {
        if (!metadataCatalogId) return null;
        return parseMetadataCatalog(await text(metadataCatalogId, 'text/markdown', 'metadata-catalog'));
      },

      /**
       * An agent with its assembled prompt. The prompt lists the role's own skills, then the work stage's skills, then
       * the agent body. The stage skills (the run's mandatory and selected skills) are delivered as full bodies outside
       * the body budget. The budget covers the role's own skills and the skills referenced from the body; a body that
       * does not fit it is linked instead, and its name is returned in `linked`.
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
        return {
          ...agent,
          prompt,
          linked,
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
