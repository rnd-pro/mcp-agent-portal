import { createHash } from 'node:crypto';
import path from 'node:path';

export const MANAGED_DIR_NAME = '.agent-workspaces';
/** The folder in a repository for its card copies while no managed root is configured. */
export const REPOSITORY_COPIES_DIR_NAME = '.agent-portal-worktrees';

export const MANAGED_BUCKETS = Object.freeze({
  worktrees: 'worktrees',
  previews: 'previews',
  artifacts: 'artifacts',
  cache: 'cache',
  trash: 'trash',
});

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * @param {string} projectsRoot
 * @returns {{ root: string, worktrees: string, previews: string, artifacts: string, cache: string, trash: string }}
 */
export function resolveManagedLayout(projectsRoot) {
  if (!path.isAbsolute(projectsRoot || '')) {
    throw new Error(`Projects root must be an absolute path, got "${projectsRoot}"`);
  }
  let root = path.join(path.resolve(projectsRoot), MANAGED_DIR_NAME);
  return Object.fromEntries([
    ['root', root],
    ...Object.values(MANAGED_BUCKETS).map(bucket => [bucket, path.join(root, bucket)]),
  ]);
}

/**
 * @param {string} identifier
 * @returns {string}
 */
export function assertIdentifier(identifier) {
  if (!IDENTIFIER_PATTERN.test(identifier) || identifier === '.' || identifier === '..') {
    throw new Error(`Invalid workspace identifier "${identifier}": use letters, digits, dots, dashes or underscores`);
  }
  return identifier;
}

/**
 * An identifier for any name. A name that is one already stays as it is; any other gets a hash of the full name, so two
 * names never share a folder.
 *
 * @param {string} name
 * @returns {string}
 */
export function toIdentifier(name) {
  if (IDENTIFIER_PATTERN.test(name)) return name;
  let readable = name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100);
  return `${readable || 'item'}-${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
}

/**
 * @param {{ worktrees: string }} layout
 * @param {string} projectId
 * @param {string} taskId
 * @returns {string}
 */
export function resolveWorktreePath(layout, projectId, taskId) {
  return path.join(layout.worktrees, assertIdentifier(projectId), assertIdentifier(taskId));
}

/**
 * @param {string} target
 * @param {string[]} projectsRoots
 * @returns {boolean}
 */
export function isManagedWorkspacePath(target, projectsRoots) {
  let resolved = path.resolve(target);
  return projectsRoots.some(projectsRoot => {
    let managedRoot = resolveManagedLayout(projectsRoot).root;
    return resolved.startsWith(managedRoot + path.sep);
  });
}

/**
 * @param {{
 *   defaultRoot: string,
 *   overrides: { scope: 'host' | 'executor', id: string, root: string }[],
 *   hostId?: string,
 *   executorId?: string
 * }} selection
 * @returns {string}
 */
export function resolveManagedRoot({ defaultRoot, overrides, hostId, executorId }) {
  let byScope = [
    { scope: 'executor', id: executorId },
    { scope: 'host', id: hostId },
  ];
  for (let { scope, id } of byScope) {
    let match = id && overrides.find(override => override.scope === scope && override.id === id);
    if (match) return match.root;
  }
  return defaultRoot;
}

/**
 * @param {string[]} projectsRoots
 * @returns {void}
 */
export function assertNoNestedManagedRoots(projectsRoots) {
  for (let candidate of projectsRoots) {
    let resolved = path.resolve(candidate);
    for (let other of projectsRoots) {
      let managedRoot = resolveManagedLayout(other).root;
      if (resolved === managedRoot || resolved.startsWith(managedRoot + path.sep)) {
        throw new Error(`Projects root "${candidate}" is nested inside the managed folder of "${other}"; choose a root outside it`);
      }
    }
  }
}
