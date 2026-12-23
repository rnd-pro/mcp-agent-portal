import path from 'node:path';

/** @typedef {{ id?: string, name?: string|null, path?: string|null, teamMemoryKey?: string|null }} WorkspaceProject */

const WORKSPACE_CONTEXT = /^workspace\/([^/]+)\/context\.md$/;
const WORKSPACE_KEY = /^(?!\.{1,2}$)[^/\\\p{Cc}]{1,100}$/u;

/**
 * The stored form of a project's Team Memory workspace key.
 * @param {unknown} value
 * @returns {string|null} null clears the key
 */
export function workspaceKey(value) {
  let key = typeof value === 'string' ? value.trim() : value;
  if (key === '' || key === null) return null;
  if (typeof key !== 'string' || !WORKSPACE_KEY.test(key)) {
    throw new Error('The Team Memory workspace key must be the name of one folder in workspace/');
  }
  return key;
}

// Names compare by letters and digits only: "Agent Portal" and "agent-portal" name one workspace; nothing else is folded.
function comparableName(name) {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
}

function matchingKeys(keys, name) {
  if (keys.includes(name)) return [name];
  let form = comparableName(name);
  return form ? keys.filter(key => comparableName(key) === form) : [];
}

/**
 * The Team Memory workspace of a project. A key stored on the project decides alone, also when its context does not
 * exist. Without a key the registered name decides; the folder name of the project path counts only when the name
 * matches no workspace; the folder of cwd counts only without a project record. An ambiguous match ends the search
 * with no workspace, so a folder never picks another project's context.
 * @param {Iterable<string>} paths Team Memory document paths; one that names several documents is repeated and makes its
 *   workspace ambiguous
 * @param {WorkspaceProject|null} project
 * @param {string|null} cwd
 * @returns {{ key: string|null, documents: string[], missing: 'unknown'|'ambiguous'|'key'|null }}
 */
export function projectWorkspace(paths, project, cwd) {
  let all = [...paths];
  let available = new Set(all);
  let workspaceOf = key => {
    let documents = [`workspace/${key}/context.md`, `workspace/${key}/focus.md`].filter(item => available.has(item));
    if (all.filter(item => documents.includes(item)).length > documents.length) return { key: null, documents: [], missing: 'ambiguous' };
    return { key, documents, missing: null };
  };
  let storedKey = project?.teamMemoryKey;
  if (storedKey) {
    return available.has(`workspace/${storedKey}/context.md`) ? workspaceOf(storedKey) : { key: null, documents: [], missing: 'key' };
  }
  let keys = [...available].map(item => item.match(WORKSPACE_CONTEXT)?.[1]).filter(Boolean);
  let names = project ? [project.name, project.path && path.basename(project.path)] : [cwd && path.basename(cwd)];
  for (let name of names.filter(Boolean)) {
    let found = matchingKeys(keys, name);
    if (found.length > 1) return { key: null, documents: [], missing: 'ambiguous' };
    if (found.length === 1) return workspaceOf(found[0]);
  }
  return { key: null, documents: [], missing: 'unknown' };
}
