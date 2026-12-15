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
