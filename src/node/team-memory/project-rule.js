import fs from 'node:fs';
import path from 'node:path';
import { getTeamMemoryRoot } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';
import { projectWorkspace } from './project-workspace.js';
import { shortHash } from './run-preparation.js';
import { cloudTeamMemory } from './team-memory-agents.js';

// A standing permission is an entry the owner wrote into the Agent Permissions section of the project context in Team
// Memory, the document agents receive with every run. An agent that relies on one quotes it, and the host looks the
// entry up in the current document. The host checks the fixed form only: section, title, mode and repository. What the
// text means is judged by the orchestrator and the audit.

/** @typedef {{ document: string, revision: string|null, quote: string }} ProjectRule */
/** @typedef {{ document: string, revision: string|null, excludedPaths: string[]|null }} SavesRule `excludedPaths`: null when the phrase cannot be read */
/** @typedef {{ missing: 'unknown'|'ambiguous'|'key' }} ProjectContextMissing */

const SECTION = /^#{1,2} Agent Permissions$/;
const HEADING = /^(?:#{1,6}(?: |$)|(?:=+|-{2,})$)/;
// What is commented out or shown as an example is no entry. A block that is not closed ends the document;
// one in a list item is closed only by an indented fence.
const NOT_IN_FORCE = /<!--[\s\S]*?(?:-->|$(?![\s\S]))|^[ \t]*((?:(?:[-*+]|\d+[.)])[ \t]+)*)(`{3,}(?![^\n]*`)|~{3,})[\s\S]*?(?:^(?=  |\t|\1[ \t]*[`~])[ \t]*\2[`~]*[ \t\r]*$|$(?![\s\S]))/gm;
const ENTRY_START = /^(?:- )?Agent Permissions · /;
const ENTRY_HEADER = /^(?:- )?Agent Permissions · [^·]* · /;
const PREVIEWS = 'Design previews';
const SAVES = 'Milestone saves to development branches';
const ALLOWED = '. Mode: allowed within stated scope. ';
const BEYOND_SCOPE = /\b(?:Conditions|Exclusions|Excluded paths):.*$/i;
const EXCLUDED_PATHS = /\bExcluded paths: (.+?)\.(?= |$)/gi;
const EXCLUDED_PATHS_MENTION = /\bexcluded (?:paths?|folders?|files?)\b/gi;
// Relative to the repository and with its closing slash; nothing in it is a pattern.
const FOLDER = /^(?:(?!\.{1,2}\/)[^\s/:?[\]{}<>"']+\/)+$/;

// Markdown exports differ in escapes, emphasis and line breaks.
function plain(text) {
  return text.replace(/[\\*`]/g, '').replace(/\s+/g, ' ').trim();
}

function permissionEntries(text) {
  let lines = text.replaceAll('\\', '').replace(NOT_IN_FORCE, '').split('\n').map(plain);
  let start = lines.findIndex(line => SECTION.test(line)) + 1;
  if (!start) return [];
  let end = lines.findIndex((line, index) => index >= start && HEADING.test(line));
  let entries = [];
  for (let line of lines.slice(start, end < 0 ? undefined : end)) {
    if (ENTRY_START.test(line)) entries.push(line);
    else if (entries.length) entries.push(`${entries.pop()} ${line}`);
  }
  return entries.map(entry => plain(entry).replace(ENTRY_HEADER, ''));
}

function allows(entry, repository, title) {
  let start = `${title}${ALLOWED}`;
  let scope = entry.startsWith(start) ? entry.slice(start.length) : '';
  if (!scope || /\bMode:/i.test(scope)) return false;
  let name = repository.replace(/[^\w]/g, '\\$&');
  return new RegExp(`(?<![\\w./-])${name}(?![\\w/-]|\\.\\w)`, 'i').test(scope.replace(BEYOND_SCOPE, ''));
}

function localWorkspacePaths(root) {
  if (!root) return [];
  let dir = path.join(root, 'workspace');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(entry => ['context.md', 'focus.md'].map(file => `workspace/${entry.name}/${file}`))
    .filter(item => fs.existsSync(path.join(root, item)));
}

async function projectContext(project, memory, root) {
  let session = memory?.open();
  let paths = session ? await session.paths() : localWorkspacePaths(root);
  let workspace = projectWorkspace(paths, project, null);
  if (workspace.missing) return { missing: workspace.missing };
  let [document] = workspace.documents;
  if (session) return session.documentByPath(document);
  let text = fs.readFileSync(path.join(root, document), 'utf8');
  return {
    path: document,
    text,
    revision: shortHash(text),
  };
}

/**
 * @param {import('./project-workspace.js').WorkspaceProject|null} project
 * @param {unknown} quote the whole entry, word for word
 * @param {string} repository `owner/name` the rule has to name
 * @param {{ memory?: ReturnType<typeof cloudTeamMemory>, root?: string|null }} [options] default: the installation's Team Memory
 * @returns {Promise<ProjectRule|ProjectContextMissing|null>} the missing cause when no workspace of the project resolves;
 *   null when the project context holds no such entry now, or it does not allow this repository
 */
export async function quotedProjectRule(project, quote, repository, { memory = cloudTeamMemory(), root = getTeamMemoryRoot() } = {}) {
  let context = await projectContext(project, memory, root);
  if (context?.missing) return context;
  let wanted = typeof quote === 'string' ? plain(quote).replace(ENTRY_HEADER, '') : '';
  if (!allows(wanted, repository, PREVIEWS)) return null;
  return context && permissionEntries(context.text).includes(wanted) ? {
    document: context.path,
    revision: context.revision,
    quote: wanted,
  } : null;
}

/**
 * As for milestone saves, resolve the registered project afresh, never a document or quote chosen by a tool caller.
 * @param {import('./project-workspace.js').WorkspaceProject} project
 * @param {string} repository
 * @param {{ memory?: ReturnType<typeof cloudTeamMemory>, root?: string|null }} [options]
 * @returns {Promise<{document: string, revision: string, prepare?: boolean, witness?: object}|null>}
 */
export async function mergeIntoMainRule(project, repository, { memory = cloudTeamMemory() } = {}) {
  if (!project || !memory) return null;
  let context = await projectContext(project, memory, null);
  if (!context?.revision || !context.text) return null;
  let title = 'Merge into main';
  let entries = permissionEntries(context.text);
  let rules = entries.filter(entry => entry.startsWith(`${title}.`));
  if (rules.length !== 1 || !allows(rules[0], repository, title)) return null;
  let grant = { document: context.path, revision: context.revision };
  let prepare = 'Prepare reviewed pull requests';
  let permissions = entries.filter(entry => entry.startsWith(prepare + '.'));
  if (permissions.length !== 1 || !allows(permissions[0], repository, prepare)) return grant;

  // Only this project's explicit witness can attest external results. A receipt never selects its own key.
  let witness = 'Independent test witness';
  let signers = entries.filter(entry => entry.startsWith(witness + '.'));
  let prefix = witness + ALLOWED + repository + ' ';
  let match = signers.length === 1 && signers[0].startsWith(prefix)
    && /^([a-z][a-z0-9-]{0,62}) Ed25519:([A-Za-z0-9_-]{43})\.$/.exec(signers[0].slice(prefix.length));
  return { ...grant, prepare: true, ...(match ? { witness: { author: match[1], key: match[2] } } : {}) };
}

// The folders an entry keeps out of every push, or null when it speaks of some in another form.
function excludedPaths(entry) {
  let phrases = [...entry.matchAll(EXCLUDED_PATHS)];
  if (phrases.length !== (entry.match(EXCLUDED_PATHS_MENTION) ?? []).length) return null;
  let folders = phrases.flatMap(([, list]) => list.split(',').map(folder => folder.trim()));
  return folders.every(folder => FOLDER.test(folder)) ? folders : null;
}

/**
 * The entry that lets the host push finished work of a project to its development branches in a repository. The host
 * looks it up itself: no agent asks for such a push, so there is no quote.
 * @param {import('./project-workspace.js').WorkspaceProject|null} project
 * @param {string} repository `owner/name` the entry has to name
 * @param {{ memory?: ReturnType<typeof cloudTeamMemory>, root?: string|null }} [options] default: the installation's Team Memory
 * @returns {Promise<SavesRule|ProjectContextMissing|null>} as for quotedProjectRule
 */
export async function milestoneSavesRule(project, repository, { memory = cloudTeamMemory(), root = getTeamMemoryRoot() } = {}) {
  let context = await projectContext(project, memory, root);
  if (!context || context.missing) return context ?? null;
  let folders = permissionEntries(context.text).filter(entry => allows(entry, repository, SAVES)).map(excludedPaths);
  return folders.length ? {
    document: context.path,
    revision: context.revision,
    excludedPaths: folders.includes(null) ? null : folders.flat(),
  } : null;
}

/**
 * What the owner should know about the key just stored on a project: no context has this name (`unknown`), the name
 * stands for several documents (`ambiguous`), another project uses the workspace (`shared`), or Team Memory could not be
 * read (`unchecked`).
 * @param {Record<string, import('./project-workspace.js').WorkspaceProject>} projects
 * @param {string} id
 * @param {{ memory?: ReturnType<typeof cloudTeamMemory>, root?: string|null }} [options] default: the installation's Team Memory
 * @returns {Promise<Array<'unknown'|'ambiguous'|'shared'|'unchecked'>>}
 */
export async function workspaceKeyWarnings(projects, id, options = {}) {
  let { teamMemoryKey } = projects[id];
  let others = Object.entries(projects).filter(([other]) => other !== id).map(([, project]) => project);
  let paths;
  try {
    let memory = options.memory === undefined ? cloudTeamMemory() : options.memory;
    paths = memory ? await memory.open().paths() : localWorkspacePaths(options.root === undefined ? getTeamMemoryRoot() : options.root);
  } catch {
    return others.some(project => project.teamMemoryKey === teamMemoryKey) ? ['shared', 'unchecked'] : ['unchecked'];
  }
  let { missing } = projectWorkspace(paths, projects[id], null);
  let shared = others.some(project => project.teamMemoryKey === teamMemoryKey || projectWorkspace(paths, project, null).key === teamMemoryKey);
  return [
    ...(missing ? [missing === 'ambiguous' ? 'ambiguous' : 'unknown'] : []),
    ...(shared ? ['shared'] : []),
  ];
}
