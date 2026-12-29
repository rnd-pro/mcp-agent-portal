import { portalCycleEnabled } from '../../ops/isolation.js';
import { browserMcpCallRefusal } from '../browser-tool-policy.js';
import { knownProjectRoots, portalContainmentContext, resolveContainedPath } from '../project-containment.js';
import { lintFile } from '../lint-service.js';
import { findInRegistry } from '../marketplace-registry.js';
import { resolveProjectDir } from '../../git-working-changes.js';
import { resolveProjectScopedToolParams } from '../../project-graph/project-scoped-args.js';
import { readProjectTree } from '../../project-graph/conditional-tree.js';
import { readScanSettings } from '../../workspace-lifecycle/settings.js';
import { getStateGraph } from '../../state-graph.js';
import { json, parseBody } from './http.js';
import { portalRestart } from '../portal-restart.js';
import { guardToolCall, localOwnerPage, recordCallerAction } from '../caller-audit.js';
import { childToolAction } from '../caller-actions.js';
import { resolveRequestCaller, verifiedRequestContext } from '../agent-identity-resolver.js';
import { guardTaskStop, isTaskStopTool } from '../task-stop-scope.js';
import { callerRefusal } from '../principal.js';
import { isPublicMcpToolServer } from '../../proxy/mcp-tool-visibility.js';
import { screenDelegationArguments } from '../../orchestration/caller-stamp.js';
import { appendDirectRunEvents, appendDirectWait, directMessages } from '../../chat-events/direct-run.js';
import { publicHistory } from '../../chat-events/public-history.js';
import * as managedPlaywright from '../../browser/managed-playwright.js';

const KNOWN_DELEGATION_TOOLS = new Set([
  'delegate_task',
  'consult_peer',
  'request_consultation',
  'schedule_task',
  'wake_task',
  'cancel_task',
  'suspend_task',
  'run_pipeline',
  'workflow_board',
]);

function managedBrowserRefusal(req) {
  return callerRefusal(resolveRequestCaller(req, { ownPage: localOwnerPage }), 'settings.limits');
}

function managedPlaywrightRoute(browserInstaller) {
  return async (req, res) => {
    try {
      let { action } = await parseBody(req);
      let refusal = managedBrowserRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      let actions = {
        enable: () => browserInstaller.enableManagedPlaywright(true),
        disable: () => browserInstaller.enableManagedPlaywright(false),
        remove: () => browserInstaller.removeManagedPlaywright({
          isInUse: browserInstaller.managedPlaywrightInUse,
        }),
      };
      if (!Object.hasOwn(actions, action)) {
        return json(res, { error: 'Choose enable, disable, or remove.' }, 400);
      }
      let runAction = actions[action];
      let status = await runAction();
      let warning = status?.warning
        ? managedPlaywright.sanitizedManagedPlaywrightFailure(new Error(status.warning))
        : undefined;
      json(res, {
        ok: true,
        removalPending: Boolean(status?.removalPending),
        ...(warning ? { warning } : {}),
      });
    } catch (error) {
      let status = /in use/i.test(error.message) ? 409 : 400;
      json(res, { error: managedPlaywright.sanitizedManagedPlaywrightFailure(error) }, status);
    }
  };
}

/**
 * @param {object} ctx
 * @param {any} ctx.proxyManager
 * @param {string} ctx.projectRoot
 * @param {{identityFor: (req: any) => string|null}} [ctx.networkAuth]
 * @param {ReturnType<typeof getStateGraph>} [ctx.stateGraph]
 * @param {() => string|{port: number}|null} [ctx.getServerAddress]
 * @returns {Record<string, (req: any, res: any) => void | Promise<void>>}
 */
export function createOperationRoutes(ctx) {
  let { proxyManager, projectRoot, getServerAddress } = ctx;
  let browserInstaller = ctx.managedPlaywright || managedPlaywright;
  let projectDirFor = (projectId) => resolveProjectDir(projectId, {
    stateGraph: ctx.stateGraph || getStateGraph(),
    projectRoot,
  });

  let restart = portalRestart({
    proxyManager,
    projectRoot,
    getPort: () => (typeof getServerAddress === 'function' ? getServerAddress()?.port : null) || null,
  });

  // Replacing or removing the Agent Pool server ends every running task. The audit wrapper journals the 403.
  function poolRefusal(req, name) {
    if (isPublicMcpToolServer(name)) return null;
    return callerRefusal(resolveRequestCaller(req, { ownPage: localOwnerPage }), 'process.agent_pool');
  }

  return {
    'POST /api/stop': (req, res) => {
      json(res, { ok: true });
      setTimeout(() => process.exit(0), 200);
    },

    'POST /api/runtime/start-refused': (req, res) => {
      json(res, { error: 'A Portal backend may not be started or replaced from an agent run; the running backend is unchanged.' }, 409);
    },

    'POST /api/restart': (req, res) => {
      let caller = resolveRequestCaller(req, { ownPage: localOwnerPage });
      let started = restart.start({
        actor: caller.name,
        taskId: caller.taskId,
      });
      if (!started.ok) {
        json(res, { error: started.message, reason: started.reason }, 409);
        return;
      }
      json(res, {
        ok: true,
        message: 'Restarting...',
        ...(started.id ? { restartId: started.id } : {}),
      });
    },

    'POST /api/mcp-call': async (req, res) => {
      try {
        let { serverName, method, params, treeRevision } = await parseBody(req);
        let context = portalContainmentContext(ctx);
        let refusal = await browserMcpCallRefusal({ serverName, method, params }, context);
        if (refusal) {
          console.error(`[mcp-call] refused: ${refusal}`);
          json(res, { error: refusal, refused: true }, 403);
          return;
        }
        if (!serverName || !method) {
          res.writeHead(400);
          res.end('Missing serverName or method');
          return;
        }
        let guarded = method === 'tools/call' ? childToolAction(serverName, params?.name) : null;
        if (guarded) {
          let verdict = await guardToolCall({
            stateGraph: getStateGraph(),
            caller: resolveRequestCaller(req, { ownPage: localOwnerPage }),
            action: guarded.action,
            target: guarded.target,
          }, () => proxyManager.requestFromChild(serverName, method, params));
          if (verdict.refusal) return json(res, { error: verdict.refusal, refused: true }, 403);
          return json(res, verdict.result);
        }
        let projectTool = serverName === 'project-graph' && method === 'tools/call';
        if (projectTool && params?.name === 'get_skeleton' && typeof treeRevision === 'string' && portalCycleEnabled()) {
          let result = await readProjectTree(context, () => ctx.networkAuth?.identityFor(req) ?? null,
            params.arguments, treeRevision, root => proxyManager.requestFromChild(serverName, method, {
              name: params.name,
              arguments: { ...params.arguments, path: root },
            }));
          if (!result) return json(res, { error: 'Project access changed', refused: true }, 403);
          return json(res, result);
        }
        let callParams = projectTool
          ? resolveProjectScopedToolParams(params || {}, projectDirFor, readScanSettings(context.stateGraph))
          : params || {};
        if (method === 'tools/call' && callParams?.arguments) {
          let caller = resolveRequestCaller(req, { ownPage: localOwnerPage });
          let screened = screenDelegationArguments(caller, callParams.arguments);
          if (screened.claim) {
            recordCallerAction(getStateGraph(), {
              caller,
              action: 'model.authorization',
              target: KNOWN_DELEGATION_TOOLS.has(callParams.name) ? callParams.name : 'unknown-tool',
              result: 'refused',
              reason: 'model authorization claim not from owner page',
            });
          }
          callParams = { ...callParams, arguments: screened.args };
        }
        let send = () => proxyManager.requestFromChild(serverName, method, callParams);
        if (method !== 'tools/call' || !isTaskStopTool(serverName, callParams.name)) return json(res, await send());
        let stopped = await guardTaskStop({
          sg: context.stateGraph,
          context: verifiedRequestContext(req, { ownPage: localOwnerPage }),
          taskId: callParams.arguments?.task_id,
        }, send);
        if (stopped.refusal) return json(res, { error: stopped.refusal, refused: true }, 403);
        json(res, stopped.result);
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/marketplace/install': async (req, res) => {
      try {
        let { name } = await parseBody(req);
        if (!name) throw new Error('Missing server name');
        let entry = findInRegistry(name);
        if (!entry) throw new Error(`"${name}" not found in registry`);
        let managed = entry.managedInstaller === 'playwright';
        let refusal = managed ? managedBrowserRefusal(req) : poolRefusal(req, name);
        if (refusal) return json(res, { error: refusal }, 403);
        if (managed) {
          try {
            let status = await browserInstaller.provisionManagedPlaywright();
            let warning = status.warning
              ? managedPlaywright.sanitizedManagedPlaywrightFailure(new Error(status.warning))
              : undefined;
            return json(res, {
              ok: true,
              name,
              ...(warning ? { warning } : {}),
            });
          } catch (error) {
            return json(res, { error: managedPlaywright.sanitizedManagedPlaywrightFailure(error) }, 503);
          }
        }
        proxyManager.addServer(name, { command: entry.command, args: entry.args });
        json(res, { ok: true, name, hot: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/marketplace/install-custom': async (req, res) => {
      try {
        let { name, command, args, env } = await parseBody(req);
        if (!name || !command) throw new Error('Missing name or command');
        let refusal = poolRefusal(req, name);
        if (refusal) return json(res, { error: refusal }, 403);
        let def = { command, args: args || [], ...(env ? { env } : {}) };
        proxyManager.addServer(name, def);
        json(res, { ok: true, name, hot: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/marketplace/remove': async (req, res) => {
      try {
        let { name } = await parseBody(req);
        if (!name) throw new Error('Missing server name');
        let refusal = poolRefusal(req, name);
        if (refusal) return json(res, { error: refusal }, 403);
        proxyManager.removeServer(name);
        json(res, { ok: true, name, hot: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/marketplace/playwright': managedPlaywrightRoute(browserInstaller),

    'POST /api/lint-file': async (req, res) => {
      try {
        let { filePath } = await parseBody(req);
        if (!filePath) {
          json(res, { error: 'Missing filePath' }, 400);
          return;
        }
        let context = portalContainmentContext(ctx);
        let contained = await resolveContainedPath(filePath, {
          roots: knownProjectRoots(context),
          base: projectRoot,
        });
        if (!contained.ok) {
          json(res, { error: `filePath: ${contained.reason}`, refused: true }, 403);
          return;
        }
        let results = await lintFile(contained.path, { projectRoot: contained.root });
        json(res, results);
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/adapter/run': async (req, res) => {
      let identityFor = () => ctx.networkAuth ? ctx.networkAuth.identityFor(req) : 'local';
      let principal;
      try {
        let {
          type, prompt, cwd, model, timeout, reasoningEffort, serviceTier, chatId, clientRequestId, lookup,
        } = await parseBody(req, 10 * 1024 * 1024);
        let journal = chatId && portalCycleEnabled();
        if (!journal && (lookup || clientRequestId !== undefined)) {
          return json(res, { error: 'Journal command unavailable. Refresh the chat.' }, 409);
        }
        if (!lookup && (!type || !prompt)) return json(res, { error: 'Missing type or prompt' }, 400);
        let graph = chatId && (proxyManager.stateGraph ?? getStateGraph());
        if (journal) {
          principal = identityFor();
          if (!principal) return json(res, { error: 'Access expired' }, 403);
          let receipt = graph.directRunReceipt(chatId, clientRequestId, principal);
          if (receipt) return json(res, receipt);
          if (lookup) return json(res, { error: 'Run unconfirmed. Check the chat before retrying.' }, 409);
        }
        // Waits (no model calls) for a free adapter and host capacity, while the client stays connected.
        let clientGone = false;
        res.on('close', () => { clientGone = true; });
        let {
          adapter,
          refusal,
          capacityWait,
        } = await proxyManager.adapterPool?.acquireWhenAdmitted(type, {
          isCancelled: () => clientGone,
        }) ?? {};
        if (capacityWait && chatId && (!journal || identityFor() === principal)) appendDirectWait(graph, chatId, capacityWait);
        if (refusal?.terminal) {
          json(res, {
            error: refusal.message,
            routing: {
              refused: true,
              kind: 'provider',
              reason: refusal.reason,
              provider: type,
            },
          }, 403);
          return;
        }
        if (!adapter) {
          let error = refusal ? refusal.message : `Adapter ${type} is not available.`;
          let admission = refusal ? {
            notStarted: true,
            ...refusal,
          } : null;
          json(res, {
            error,
            admission,
          }, 503);
          return;
        }
        try {
          let startedAt = Date.now();
          if (journal && identityFor() !== principal) return json(res, { error: 'Access expired' }, 403);
          if (journal && !graph.reserveDirectRun(chatId, clientRequestId, principal)) {
            return json(res, graph.directRunReceipt(chatId, clientRequestId, principal));
          }
          let { runEvents, ...result } = await adapter.run({ prompt, cwd, model, timeout, reasoningEffort, serviceTier }) ?? {};
          // The run's configuration and observed events go into the chat history when the caller names it.
          if (chatId) {
            appendDirectRunEvents(graph, chatId, {
              type,
              ...(journal ? { runId: clientRequestId } : {}),
              runEvents: runEvents ?? [],
              routing: result.routing ?? null,
              model: model ?? null,
              reasoningEffort: reasoningEffort ?? null,
              startedAt,
            });
            if (journal) {
              graph.settleDirectRun(chatId, clientRequestId, directMessages(result), result.error ? 'error' : 'done');
              if (identityFor() !== principal) return json(res, { error: 'Access expired' }, 403);
              return json(res, { ...publicHistory(result), control: graph.sessionControl(chatId) });
            }
          }
          json(res, result);
        } finally {
          proxyManager.adapterPool.release(adapter);
        }
      } catch (err) {
        if (principal && identityFor() !== principal) return json(res, { error: 'Access expired' }, 403);
        if (principal && [403, 409].includes(err.status)) return json(res, { error: err.message }, err.status);
        if (err.routing) {
          json(res, {
            error: err.message,
            routing: err.routing,
          }, 403);
          return;
        }
        json(res, { error: err.message }, 500);
      }
    },
  };
}
