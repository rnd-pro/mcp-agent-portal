import path from 'node:path';

import { createPortalWorkspaceLifecycle } from '../../workspace-lifecycle/runtime.js';
import { allManagedRoots } from '../../workspace-lifecycle/exclusion.js';
import { conversationArchiveHours, lifecycleSettingsUpdate, normalizeLifecycleSettings } from '../../workspace-lifecycle/settings.js';
import { getStateGraph } from '../../state-graph.js';
import { localPageWriteRefusal } from '../network-auth.js';
import { json, parseBody } from './http.js';

/**
 * Runtime Control, Workspaces: read-only inventory and dry run, plus the guarded actions pin, quarantine
 * and restore. Every action re-evaluates protection server-side; the panel never decides.
 *
 * @param {{ lifecycle?: ReturnType<typeof createPortalWorkspaceLifecycle>, stateGraph?: any }} [ctx]
 * @returns {Record<string, (req: any, res: any) => Promise<void>>}
 */
export function createWorkspaceLifecycleRoutes(ctx = {}) {
  let lifecycle = ctx.lifecycle ?? null;
  let getLifecycle = () => (lifecycle ??= createPortalWorkspaceLifecycle({ stateGraph: ctx.stateGraph }));
  let getGraph = () => ctx.stateGraph ?? getStateGraph();

  function action(handler) {
    return async (req, res) => {
      let refusal = localPageWriteRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      try {
        let result = await handler(await parseBody(req));
        json(res, result, result.ok === false ? 409 : 200);
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    };
  }

  return {
    'GET /api/workspaces': async (_req, res) => {
      try {
        json(res, { ok: true, ...(await getLifecycle().inventory()) });
      } catch (err) {
        json(res, { ok: false, error: err.message }, 500);
      }
    },
    'GET /api/workspaces/dry-run': async (_req, res) => {
      try {
        json(res, { ok: true, ...(await getLifecycle().dryRun()) });
      } catch (err) {
        json(res, { ok: false, error: err.message }, 500);
      }
    },
    'GET /api/workspaces/settings': async (_req, res) => {
      try {
        let settings = getGraph().getSettings();
        let { workspaceLifecycle, conversationArchive = null } = settings;
        json(res, {
          ...normalizeLifecycleSettings(workspaceLifecycle),
          conversationArchive,
          conversationArchiveHours: conversationArchiveHours(settings),
        });
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },
    'POST /api/workspaces/settings': action(async (body) => {
      let update = lifecycleSettingsUpdate(body);
      getGraph().setSettings(update, 'http');
      return { ok: true, settings: update.workspaceLifecycle };
    }),
    'POST /api/workspaces/pin': action(async ({ id, pinned }) => {
      getLifecycle().pin(id, pinned);
      return { ok: true };
    }),
    'POST /api/workspaces/worktrees': action(async (body) => {
      let settings = normalizeLifecycleSettings(getGraph().getSettings().workspaceLifecycle);
      if (typeof body.projectsRoot !== 'string' || !allManagedRoots(settings).includes(path.resolve(body.projectsRoot))) {
        throw new Error('Projects root is not configured. Add it to the workspace settings first');
      }
      return { ok: true, entry: await getLifecycle().createWorktree(body) };
    }),
    'POST /api/workspaces/quarantine': action(({ id }) => getLifecycle().quarantine(id)),
    'POST /api/workspaces/restore': action(({ id }) => getLifecycle().restore(id)),
    'POST /api/workspaces/reconcile': action(() => getLifecycle().reconcile().then(result => ({ ok: true, ...result }))),
  };
}
