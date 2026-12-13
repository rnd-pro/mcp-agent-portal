import { parseMarkdownFrontmatter } from '../agents/frontmatter.js';

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DOC_URL_RE = /https:\/\/docs\.google\.com\/document\/d\/([\w-]+)/;
const LINK_RE = /\[([^\]]+)\]\((https:\/\/docs\.google\.com\/document\/d\/[\w-]+[^)]*)\)/g;
const PATH_RE = /^[\w.@-]+(?:\/[\w.@-]+)*\.md$/;
const CACHE_TTL_MS = 5 * 60_000;

export class TeamMemoryError extends Error {
  /**
   * @param {string} code `not_configured`, `unavailable`, `agent_not_found`, `skill_not_found`
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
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
 * Catalog path of a skill named in an agent's frontmatter: `skills/<any>/<name>.md` or
 * `skills/<any>/<name>/SKILL.md`.
 * @param {Map<string, string>} catalog
 * @param {string} name
 * @returns {string | null}
 */
export function skillPath(catalog, name) {
  for (let path of catalog.keys()) {
    if (!path.startsWith('skills/')) continue;
    if (path.endsWith(`/${name}.md`) || path.endsWith(`/${name}/SKILL.md`)) return path;
  }
  return null;
}

/**
 * Reads Google Docs as text through the Google Workspace integration's identity (Drive export over REST with
 * the integration's token), within the agents' Drive permission: Team Memory is context agents work from.
 * @param {object} workspace the `googleWorkspace` plugin service
 * @returns {(id: string, mimeType: 'text/plain' | 'text/markdown') => Promise<string>}
 */
export function createWorkspaceDocReader(workspace) {
  return async (id, mimeType) => {
    if (workspace.permissions.agents.drive === 'none') {
      throw new TeamMemoryError('unavailable', 'The agents permission for Google Drive is "none", so Team Memory documents cannot be read.');
    }
    let url = `${DRIVE_FILES_API}/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(mimeType)}`;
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
      let text = await response.text();
      if (!response.ok) {
        let message = text;
        try {
          message = JSON.parse(text).error?.message ?? text;
        } catch {}
        throw new TeamMemoryError('unavailable', `Google Drive could not export document ${id} (${response.status}): ${String(message).slice(0, 200)}`);
      }
      return text.replace(/^﻿/, '');
    }
  };
}

/**
 * Team Memory as it lives now: Google Docs are the source of truth, and the entry point document links every
 * document by its source path. Agent definitions (`agents/<slug>.md`) and the skills they name are resolved
 * there and assembled into the agent's prompt like the local agent files were (frontmatter skills first, inline
 * `{{skill:name}}` in place, joined by `---`); an orchestrator also gets the catalog of the other agents.
 * Documents are cached for a few minutes.
 * @param {object} options
 * @param {string} options.entryPoint entry point document URL or id
 * @param {(id: string, mimeType: 'text/plain' | 'text/markdown') => Promise<string>} options.readDocument
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 */
export function createCloudTeamMemory(options) {
  let { readDocument, now = Date.now, ttlMs = CACHE_TTL_MS } = options;
  let entryId = documentId(options.entryPoint);
  if (!entryId) throw new TeamMemoryError('not_configured', `The Team Memory entry point "${options.entryPoint}" is not a Google Docs URL or id.`);
  /** @type {Map<string, { at: number, value: Promise<any> }>} */
  let cache = new Map();

  function cached(key, load) {
    let entry = cache.get(key);
    if (entry && now() - entry.at < ttlMs) return entry.value;
    let value = load();
    cache.set(key, {
      at: now(),
      value,
    });
    value.catch(() => cache.delete(key));
    return value;
  }

  function catalog() {
    return cached('catalog', async () => parseCatalog(await readDocument(entryId, 'text/markdown')));
  }

  function documentText(path) {
    return cached(`doc:${path}`, async () => {
      let id = (await catalog()).get(path);
      if (!id) throw new TeamMemoryError(path.startsWith('agents/') ? 'agent_not_found' : 'skill_not_found', `Team Memory has no document for ${path}.`);
      return readDocument(id, 'text/plain');
    });
  }

  async function skillText(name) {
    let path = skillPath(await catalog(), name);
    if (!path) throw new TeamMemoryError('skill_not_found', `Team Memory has no skill "${name}".`);
    return (await documentText(path)).trim();
  }

  async function agentDefinition(slug) {
    let raw = await documentText(`agents/${slug}.md`);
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

  async function agentCatalog(excludeSlug) {
    let lines = [];
    for (let slug of (await agentSlugs()).filter(item => item !== excludeSlug)) {
      let agent = await agentDefinition(slug);
      let group = agent.resourceGroup ? `, group: ${agent.resourceGroup}` : '';
      lines.push(`- **${slug}** (${agent.role}${group}): ${agent.description}`);
    }
    return lines.length ? `[Available Agents]\n${lines.join('\n')}` : '';
  }

  return {
    entryId,

    /**
     * An agent with its assembled prompt. Skills of the work stage are added after the role's own skills.
     * @param {string} slug
     * @param {object} [options]
     * @param {string[]} [options.stageSkills]
     * @returns {Promise<{ slug: string, description: string, role: string, resourceGroup: string | null, skills: string[], prompt: string }>}
     */
    async resolveAgent(slug, { stageSkills = [] } = {}) {
      let { body, ...agent } = await agentDefinition(slug);
      agent.skills = [...new Set([...agent.skills, ...stageSkills])];
      let parts = [];
      for (let name of agent.skills) parts.push(await skillText(name));
      let inline = new Map();
      for (let [, name] of body.matchAll(/\{\{skill:([\w][\w-]*)\}\}/g)) {
        if (!inline.has(name)) inline.set(name, await skillText(name));
      }
      parts.push(body.replace(/\{\{skill:([\w][\w-]*)\}\}/g, (_, name) => inline.get(name)));
      let prompt = parts.join('\n\n---\n\n');
      if (agent.role === 'orchestrator') {
        let others = await agentCatalog(agent.slug);
        if (others) prompt += `\n\n${others}`;
      }
      return {
        ...agent,
        prompt,
      };
    },

    /** Slugs of the agents the entry point lists. */
    listAgents: agentSlugs,
  };
}
