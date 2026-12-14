// Project containment: a path that a request names must resolve, after symbolic links, inside a registered
// project root (the Portal's start-up root or a project in the project registry). Relative paths resolve
// against the request's project. `..` segments are refused, because the operating system applies them after
// following links while a lexical check applies them before. Percent-encoded separators and dots are refused
// instead of being decoded, so no later layer can turn them into a traversal.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getStateGraph } from '../state-graph.js';

const ENCODED_PATH_CHARS = /%(2e|2f|5c|00)/i;

/**
 * @param {string} root
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isPathInside(root, targetPath) {
  let rel = path.relative(root, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * @param {string} root
 * @param {string} targetPath
 * @param {string} label
 * @returns {Promise<string>} the real target path
 */
export async function assertRealPathInside(root, targetPath, label) {
  let [realRoot, realTarget] = await Promise.all([
    fs.realpath(root),
    fs.realpath(targetPath),
  ]);
  if (!isPathInside(realRoot, realTarget)) {
    throw new Error(`${label} must stay inside configured root`);
  }
  return realTarget;
}

/**
 * The real path of `target`, or of its nearest existing ancestor joined with the rest, so a path that does
 * not exist yet still resolves the links of the folders above it.
 * @param {string} target
 * @returns {Promise<string>}
 */
async function realPathOfNearest(target) {
  let rest = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...rest);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      let parent = path.dirname(current);
      if (parent === current) return target;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * The project registry and start-up root a route checks paths against.
 * @param {{ stateGraph?: any, projectRoot: string }} ctx
 * @returns {{ stateGraph: any, projectRoot: string }}
 */
export function portalContainmentContext(ctx) {
  return {
    stateGraph: ctx.stateGraph || getStateGraph(),
    projectRoot: ctx.projectRoot,
  };
}

/**
 * @typedef {object} ProjectRootsContext
 * @property {{ getProjectHistory?: () => Array<{ id?: string, path?: string }> }} [stateGraph] the project registry
 * @property {string} projectRoot the Portal's start-up root
 */

/**
 * @param {unknown} root
 * @returns {string|null} the normalised root, or null for a value that is not an absolute path
 */
function projectRootOf(root) {
  return typeof root === 'string' && path.isAbsolute(root) ? path.resolve(root) : null;
}

/**
 * Registered project roots: the start-up root and every project in the registry.
 * @param {ProjectRootsContext} context
 * @returns {string[]}
 */
export function knownProjectRoots({ stateGraph, projectRoot }) {
  let registered = stateGraph?.getProjectHistory?.() || [];
  let roots = [
    projectRoot,
    ...registered.map((project) => project.path),
  ].map(projectRootOf).filter(Boolean);
  return [...new Set(roots)];
}

/**
 * The folder of a Portal project: a registered project's root, or the start-up root when no projectId is given.
 * Clients pass project IDs, never folder paths. A registered project resolves only to a root that
 * `knownProjectRoots` lists; an entry without an absolute path counts as unknown.
 * @param {unknown} projectId
 * @param {ProjectRootsContext} context
 * @returns {string}
 */
export function resolveProjectDir(projectId, { stateGraph, projectRoot }) {
  if (!projectId) return projectRoot;
  let project = stateGraph?.getProjectHistory?.().find((item) => item.id === projectId);
  let root = projectRootOf(project?.path);
  if (!root) throw new Error(`Unknown project: ${projectId}`);
  return root;
}

/**
 * Resolve a requested path inside the known project roots.
 * @param {unknown} requested - absolute, or relative to `base`
 * @param {{ roots: string[], base: string }} scope
 * @returns {Promise<{ ok: true, path: string, root: string } | { ok: false, reason: string }>}
 */
export async function resolveContainedPath(requested, { roots, base }) {
  if (typeof requested !== 'string' || !requested.trim()) return { ok: false, reason: 'path must be a non-empty string' };
  if (requested.includes('\0')) return { ok: false, reason: 'path contains a NUL byte' };
  if (ENCODED_PATH_CHARS.test(requested)) return { ok: false, reason: 'percent-encoded path characters are refused' };
  if (requested.split(/[\\/]+/).includes('..')) return { ok: false, reason: 'parent directory segments are refused' };
  let target = await realPathOfNearest(path.resolve(base, requested));
  for (let root of roots) {
    let realRoot = await realPathOfNearest(root);
    if (isPathInside(realRoot, target)) return { ok: true, path: target, root: realRoot };
  }
  return { ok: false, reason: 'path is outside the registered project roots' };
}
