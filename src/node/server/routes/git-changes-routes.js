import { getStateGraph } from '../../state-graph.js';
import {
  listWorkingChanges,
  readWorkingChangeDiff,
} from '../../git-working-changes.js';
import { resolveProjectDir } from '../project-containment.js';
import { json } from './http.js';

/**
 * Read-only routes for the uncommitted Git changes of an open project.
 * @param {{ projectRoot: string, stateGraph?: any }} ctx
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>>}
 */
export function createGitChangesRoutes(ctx) {
  let getContext = () => ({
    stateGraph: ctx.stateGraph || getStateGraph(),
    projectRoot: ctx.projectRoot,
  });

  return {
    'GET /api/git/changes': async (req, res) => {
      try {
        let url = new URL(req.url, 'http://localhost');
        let projectDir = resolveProjectDir(url.searchParams.get('projectId'), getContext());
        json(res, {
          ok: true,
          ...await listWorkingChanges(projectDir),
        });
      } catch (err) {
        json(res, {
          error: err.message,
        }, 400);
      }
    },

    'GET /api/git/diff': async (req, res) => {
      try {
        let url = new URL(req.url, 'http://localhost');
        let projectDir = resolveProjectDir(url.searchParams.get('projectId'), getContext());
        json(res, {
          ok: true,
          ...await readWorkingChangeDiff(projectDir, {
            path: url.searchParams.get('path'),
            oldPath: url.searchParams.get('oldPath'),
            area: url.searchParams.get('area'),
          }),
        });
      } catch (err) {
        json(res, {
          error: err.message,
        }, 400);
      }
    },
  };
}
