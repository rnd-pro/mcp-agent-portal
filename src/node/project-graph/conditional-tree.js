import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isExcludedFromScanning } from '../workspace-lifecycle/exclusion.js';
import { readScanSettings } from '../workspace-lifecycle/settings.js';

/**
 * A registered project and a different registered project's path are not a valid pair.
 * @param {{ stateGraph: any }} context
 * @param {() => string | null} identityFor
 * @param {{ path: string, projectId: string }} args
 * @returns {Promise<{ root: string, key: string } | null>}
 */
async function treeScope(context, identityFor, args) {
  let { projectId, path: requested } = args || {};
  if (typeof projectId !== 'string' || !projectId || typeof requested !== 'string') return null;
  let registeredRoot = () => context.stateGraph.getProjectHistory().find(project => project.id === projectId)?.path;
  let registered = registeredRoot();
  if (!registered || !path.isAbsolute(registered)) return null;
  registered = path.resolve(registered);
  if (path.resolve(registered, requested) !== registered) return null;
  let root = await realpath(registered);
  let principal = identityFor();
  let latest = registeredRoot();
  if (!principal || !latest || path.resolve(latest) !== registered) return null;
  let scan = readScanSettings(context.stateGraph);
  if (isExcludedFromScanning(registered, scan) || isExcludedFromScanning(root, scan)) return null;
  return { root, key: JSON.stringify(['tree-v1', principal, registered, root, scan, args]) };
}

/**
 * Revalidate the authorized root, including on an unchanged return. The caller checks
 * browser tool policy first. Only the transfer to this window can be skipped.
 * @param {{ stateGraph: any, projectRoot: string }} context
 * @param {() => string | null} identityFor
 * @param {{ path: string, projectId: string }} args
 * @param {string} knownRevision
 * @param {(root: string) => Promise<any>} read
 * @returns {Promise<object | null>} null if the scope no longer authorizes delivery
 */
export async function readProjectTree(context, identityFor, args, knownRevision, read) {
  let scope = await treeScope(context, identityFor, args);
  if (!scope) return null;
  let result = await read(scope.root);
  let current = await treeScope(context, identityFor, args);
  if (current?.key !== scope.key) return null;
  let text = result?.content?.[0]?.text;
  if (result?.isError || result?.error || typeof text !== 'string') return result;
  let tree = JSON.parse(text);
  if (!tree?.L || !tree.s || tree.error) throw new Error('Invalid project tree');
  let treeRevision = createHash('sha256').update(scope.key).update(text).digest('base64url');
  return treeRevision === knownRevision
    ? { treeRevision, unchanged: true }
    : { ...result, treeRevision };
}
