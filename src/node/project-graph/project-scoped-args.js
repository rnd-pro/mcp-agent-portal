// Project Graph tool calls from the browser carry the project id with a path. A call sent before the browser
// knew the project root has a relative path ('.' for the whole project), which the Project Graph server would
// otherwise resolve against its own working directory and so answer with another project's graph.
import path from 'node:path';
import { assertNotManagedPath } from '../workspace-lifecycle/exclusion.js';

// Tools take files besides the path of the project: one, a list, or a scope that may also be a keyword.
function assertGraphPaths(root, { file, files, scope }, settings, action) {
  let named = [file, files, scope].flat().filter(item => typeof item === 'string');
  for (let target of ['.', ...named]) assertNotManagedPath(path.resolve(root, target), settings, action);
}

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
    assertGraphPaths(args.path, args, scanSettings, 'index');
    return params;
  }
  if (!args.projectId) return params;
  assertGraphPaths(path.join(projectDirFor(args.projectId), args.path), args, scanSettings, 'index');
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
  if (serverName !== 'project-graph' || !args) return;
  // Only the relative path itself is judged: the root it applies to is chosen by the Portal, not by the caller.
  assertGraphPaths(path.resolve(path.sep, typeof args.path === 'string' ? args.path : '.'), args, readScan(),
    'index (run the Project Graph command line inside the checkout instead)');
}
