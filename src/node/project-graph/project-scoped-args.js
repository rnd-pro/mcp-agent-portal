// Project Graph tool calls from the browser carry the project id with a path. A call sent before the browser
// knew the project root has a relative path ('.' for the whole project), which the Project Graph server would
// otherwise resolve against its own working directory and so answer with another project's graph.
import path from 'node:path';
import { assertNotManagedPath } from '../workspace-lifecycle/exclusion.js';

/**
 * Resolves a relative `arguments.path` of a `tools/call` inside the project named by `arguments.projectId`.
 * @param {any} params - JSON-RPC params of a `tools/call`
 * @param {(projectId: string) => string} projectDirFor - the folder of a registered project; throws for an unknown one
 * @param {{ roots: string[], overrides: { root: string }[] }} [scanSettings] - managed folders the graph never indexes
 * @returns {any}
 */
export function resolveProjectScopedToolParams(params, projectDirFor, scanSettings = { roots: [], overrides: [] }) {
  let args = params?.arguments;
  if (typeof args?.path !== 'string') return params;
  if (path.isAbsolute(args.path)) {
    assertNotManagedPath(args.path, scanSettings, 'index');
    return params;
  }
  if (!args.projectId) return params;
  assertNotManagedPath(path.join(projectDirFor(args.projectId), args.path), scanSettings, 'index');
  return {
    ...params,
    arguments: {
      ...args,
      path: path.join(projectDirFor(args.projectId), args.path),
    },
  };
}

/**
 * Refuses an agent's Project Graph call that names a card copy or another managed path: the shared server indexes
 * projects only.
 * @param {string} serverName
 * @param {any} args - the arguments of a `tools/call`
 * @param {() => { roots: string[], overrides: { root: string }[] }} readScan - read only for a Project Graph call
 * @returns {void}
 */
export function assertGraphCallPath(serverName, args, readScan) {
  if (serverName !== 'project-graph' || typeof args?.path !== 'string') return;
  // Only the relative path itself is judged: the root it applies to is chosen by the Portal, not by the caller.
  assertNotManagedPath(path.resolve(path.sep, args.path), readScan(),
    'index (run the Project Graph command line inside the checkout instead)');
}
