import { getStateGraph } from '../../state-graph.js';
import { getWorkflowBoardService } from '../../workflow-board-service.js';
import { isLocalRequest } from '../network-auth.js';
import { derivePrincipal } from '../principal.js';
import { json, parseBody as parseJsonBody } from './http.js';
import { withoutPrototypeKeys } from '../../../iso/safe-keys.js';
import { createImprovementProposalRoutes } from './improvement-proposal-routes.js';
import { resolveRequestCaller, verifiedRequestContext } from '../agent-identity-resolver.js';
import { localOwnerPage, runCallerAction } from '../caller-audit.js';
import { markVerdict } from '../caller-verdict.js';

async function parseBody(req) {
  return withoutPrototypeKeys(await parseJsonBody(req));
}

function routeError(res, error) {
  json(res, { ok: false, error: error.message }, 400);
}

function queryValue(req, name) {
  let url = new URL(req.url, 'http://localhost');
  return url.searchParams.get(name);
}

function queryBoolean(req, name, fallback = false) {
  let value = queryValue(req, name);
  if (value === null) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

export function createWorkflowBoardRoutes(ctx = {}) {
  // Reuse the server's orchestration listener. A new service per inspector GET retains every reader.
  let service;
  function resolveService() {
    service ??= getWorkflowBoardService(ctx.proxyManager, ctx);
    return service;
  }

  // Server-derived HTTP identity. A same-uid loopback request is the bootstrap human
  // (Option B); a verified LAN session (tracked by the network-auth controller) is a
  // remote human. Anything else is anonymous (defense-in-depth — such requests are
  // normally already blocked upstream by requireNetworkAuthorization). The request
  // body never supplies identity.
  let principalForRequest = (req) => {
    let caller = resolveRequestCaller(req);
    if (caller.type === 'agent_run') return derivePrincipal({ channel: 'mcp', verifiedSlug: caller.name });
    if (isLocalRequest(req)) return derivePrincipal({ channel: 'loopback' });
    if (ctx.networkAuth?.isAuthorized?.(req)) {
      return derivePrincipal({ channel: 'http-session', human: true, label: 'human' });
    }
    return derivePrincipal({ channel: 'unknown' });
  };

  let mutationContext = (req) => {
    let callerContext = verifiedRequestContext(req, { ownPage: localOwnerPage });
    return {
      proxyManager: ctx.proxyManager,
      principal: principalForRequest(req),
      caller: callerContext.caller,
      callerContext,
    };
  };

  let requestTransition = async (req, res) => {
    try {
      let body = await parseBody(req);
      let result = await resolveService().requestWorkflowTransition(body, mutationContext(req));
      markVerdict(res, result);
      json(res, { ok: true, result });
    } catch (error) {
      routeError(res, error);
    }
  };

  return {
    ...createImprovementProposalRoutes({ resolveService, mutationContext }),

    // The per-root idea-realization rollup rides this existing projection response: the service stamps
    // metadata.realization onto each root card. No new query param or route.
    'GET /api/workflow-board': async (req, res) => {
      try {
        let service = resolveService();
        let projection = await service.getBoardProjectionWithRuntime({
          boardId: queryValue(req, 'boardId'),
          projectId: queryValue(req, 'projectId') ?? queryValue(req, 'project'),
          goalId: queryValue(req, 'goalId') ?? queryValue(req, 'goal'),
          chatId: queryValue(req, 'chatId') ?? queryValue(req, 'chat'),
          includeCards: queryBoolean(req, 'includeCards', true),
          includeEvents: queryBoolean(req, 'includeEvents', false),
          includeRuntime: queryBoolean(req, 'includeRuntime', false),
          compact: queryBoolean(req, 'compact', false),
          // The web board list opt-in for the compact face projection (truncated events/runs, no
          // body/context, top-level cards[] dropped). Must be forwarded here or the service never
          // sees it and ships the full ~4.5MB v2 projection.
          cardView: queryValue(req, 'cardView') ?? queryValue(req, 'card_view'),
          eventLimit: queryValue(req, 'eventLimit'),
          view: queryValue(req, 'view'),
          mode: queryValue(req, 'mode'),
          importMarkdown: queryBoolean(req, 'importMarkdown', false),
          reconcileRuntime: queryBoolean(req, 'reconcileRuntime', false),
        }, { proxyManager: ctx.proxyManager });
        json(res, { ok: true, projection });
      } catch (error) {
        routeError(res, error);
      }
    },

    // Lazy card detail for the inspector: the FULL card (full events/runs/body/context/checks/
    // metadata/history) the compact face list projection omits. Fetched on card selection and cached
    // per id for the session.
    'GET /api/workflow-board/card': (req, res) => {
      try {
        let detail = resolveService().getWorkflowCardDetail({
          boardId: queryValue(req, 'boardId'),
          projectId: queryValue(req, 'projectId') ?? queryValue(req, 'project'),
          goalId: queryValue(req, 'goalId') ?? queryValue(req, 'goal'),
          chatId: queryValue(req, 'chatId') ?? queryValue(req, 'chat'),
          cardId: queryValue(req, 'cardId') ?? queryValue(req, 'card'),
        });
        if (!detail.card) {
          json(res, { ok: false, error: 'Workflow card not found.' }, 404);
          return;
        }
        json(res, { ok: true, ...detail });
      } catch (error) {
        routeError(res, error);
      }
    },

    // Completion wait: answers when the card settles in a terminal column, or after `timeoutMs`
    // (default 5 min, max 1 h) with `settled: false` and its waiting reason. A caller that ended its
    // turn after submitting runs this as a blocking background command and resumes on the answer.
    'GET /api/workflow-board/card/wait': async (req, res) => {
      try {
        let aborted = new AbortController();
        res.on('close', () => aborted.abort());
        let result = await resolveService().waitForCardSettlement({
          cardId: queryValue(req, 'cardId') ?? queryValue(req, 'card'),
          timeoutMs: queryValue(req, 'timeoutMs'),
          signal: aborted.signal,
        });
        if (!res.writableEnded) json(res, { ok: true, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'GET /api/workflow-board/boards': (req, res) => {
      try {
        let result = resolveService().listWorkflowBoards({
          projectId: queryValue(req, 'projectId') ?? queryValue(req, 'project'),
          scope: queryValue(req, 'scope'),
          includeArchived: queryBoolean(req, 'includeArchived', false),
          limit: queryValue(req, 'limit'),
        });
        json(res, { ok: true, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/main': (req, res) => {
      if (principalForRequest(req).kind !== 'human') return json(res, { error: 'Owner session required.' }, 403);
      try {
        let main = resolveService().orchestration.ensureMain();
        json(res, { ok: true, chatId: main.chatId });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/cards': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().createWorkItem(body, mutationContext(req));
        json(res, { ok: true, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/cards/update': async (req, res) => {
      try {
        let body = await parseBody(req);
        let service = resolveService();
        await service.assertKnownExecuteRole?.(body);
        let result = await service.updateWorkItem(body, mutationContext(req));
        json(res, { ok: true, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/cards/claim-files': async (req, res) => {
      try {
        let body = await parseBody(req);
        json(res, { ...await resolveService().claimFiles(body, mutationContext(req)) });
      } catch (error) {
        routeError(res, error);
      }
    },

    'GET /api/workflow-board/copies': async (req, res) => {
      try {
        json(res, await resolveService().getCopiesReport());
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/cards/commit-review': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().reviewCardCommitForCard(body, mutationContext(req));
        json(res, { ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/cards/commit': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().commitCardForCard(body, mutationContext(req));
        json(res, { ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/cards/reconcile-delivered': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().reconcileDeliveredCard(body, mutationContext(req));
        json(res, { ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    // Axis C human-agent collaboration surface. Server-derived-principal seam: a loopback or
    // verified-LAN request is the human, attribution is frozen from that principal, and the request body
    // never supplies identity. These are the human's only reachable entry into the comment stream and the
    // human→orchestrator reply path (the reply IS how a parked needs-decision card is answered); without
    // them the service methods are unreachable from outside an agent run.
    'POST /api/workflow-board/cards/comment': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().addCardComment(body, mutationContext(req));
        json(res, { ok: result.ok !== false, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'GET /api/workflow-board/cards/comments': (req, res) => {
      try {
        let result = resolveService().listCardComments({
          boardId: queryValue(req, 'boardId'),
          cardId: queryValue(req, 'cardId') ?? queryValue(req, 'card_id'),
        });
        json(res, { ok: result.ok !== false, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/cards/reply': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().replyToCard(body, mutationContext(req));
        json(res, { ok: result.ok !== false, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    // Iterative re-decomposition rides this existing route: each call bumps the parent's monotonic
    // decomposeWaveSeq and stamps it (with rootCardId) onto the wave's children — per-wave join state
    // rides the returned result, no new param or route. Per-root convergence is enforced service-side
    // at the candidate-admission gate, not here.
    'POST /api/workflow-board/decompose': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().decomposeWorkItem(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/transition': requestTransition,
    'POST /api/workflow-board/transitions': requestTransition,

    'POST /api/workflow-board/enqueue': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().enqueueWorkflowCard(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/dependencies/link': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().linkDependency(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/dependencies/unlink': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().unlinkDependency(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/columns/define': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().defineWorkflowColumn(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/columns/delete': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().deleteWorkflowColumn(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/transitions/define': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().defineWorkflowTransition(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/gates/define': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().defineWorkflowGate(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    // An optional `subscription.wave` ordinal rides the existing body passthrough into
    // orchestrateWorkItem; the service's join reuse guard uses it to skip a retired prior-wave join and
    // mint a fresh one for the current wave. No new param at this layer.
    'POST /api/workflow-board/orchestrate': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().orchestrateWorkItem(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/control': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().controlWorkItem(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    // Owner controls of a card (both board views): the actions with the reason one is unavailable, a
    // preview, and the command itself. A stale or repeated command answers 409 with the current state.
    'GET /api/workflow-board/card/controls': (req, res) => {
      try {
        let result = resolveService().ownerControls.list({
          cardId: queryValue(req, 'cardId') ?? queryValue(req, 'card_id'),
        }, mutationContext(req));
        json(res, result);
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/card/controls/preview': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().ownerControls.preview(body, mutationContext(req));
        json(res, result);
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/card/controls/apply': async (req, res) => {
      try {
        let body = await parseBody(req);
        let answer = async () => {
          let result = await resolveService().ownerControls.apply(body, mutationContext(req));
          if (result.ok === false) res.callerVerdict = result.status ?? 'blocked';
          let conflict = [
            'stale',
            'duplicate',
            'conflict',
          ].includes(result.status);
          json(res, result, conflict ? 409 : 200);
        };
        if (body.action === 'activate_runtime') {
          await runCallerAction({ stateGraph: getStateGraph(), req, res, action: 'process.replace', target: 'runtime.activate' }, answer);
        } else {
          await answer();
        }
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/delete': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().deleteWorkItem(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/columns/update': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = resolveService().updateWorkflowColumn(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    // An optional `automation.rootConvergence` override rides the existing body passthrough into
    // updateWorkflowBoard, where normalizeWorkflowBoardAutomation merges it. Unlike the board budget it
    // has no opt-in gate: the per-root convergence limits always apply, and on breach the service holds
    // the cards of the root in their stages.
    'POST /api/workflow-board/automation': async (req, res) => {
      try {
        let body = await parseBody(req);
        let action = body.action ?? body.control;
        let service = resolveService();
        let result = action
          ? await service.controlWorkflowBoard(body, mutationContext(req))
          : service.updateWorkflowBoard(body, mutationContext(req));
        markVerdict(res, result);
        json(res, { ok: true, result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'GET /api/workflow-board/events': (req, res) => {
      try {
        let events = resolveService().listEvents({
          boardId: queryValue(req, 'boardId'),
          cardId: queryValue(req, 'cardId'),
          eventTypes: queryValue(req, 'eventType') ?? queryValue(req, 'eventTypes'),
          limit: queryValue(req, 'limit'),
        });
        json(res, { ok: true, events });
      } catch (error) {
        routeError(res, error);
      }
    },

    'GET /api/workflow-board/recovery': (req, res) => {
      try {
        let recovery = resolveService().getRecoveryState({
          boardId: queryValue(req, 'boardId'),
          projectId: queryValue(req, 'projectId') ?? queryValue(req, 'project'),
        });
        json(res, { ok: true, recovery });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/recovery/reconcile': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().reconcileWorkflowRecovery(body, mutationContext(req));
        json(res, { ok: true, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/markdown/import': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().importWorkflowWorkItems(body, mutationContext(req));
        json(res, { ok: true, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'POST /api/workflow-board/markdown/export': async (req, res) => {
      try {
        let body = await parseBody(req);
        let result = await resolveService().exportWorkflowWorkItem(body, mutationContext(req));
        json(res, { ok: true, ...result });
      } catch (error) {
        routeError(res, error);
      }
    },

    'GET /api/workflow-board/markdown/sections': async (req, res) => {
      let principal = principalForRequest(req);
      if (principal.kind !== 'human') return json(res, { ok: false, error: 'Owner session required.' }, 403);
      try {
        let result = await resolveService().resolveWorkflowMarkdown({
          cardId: queryValue(req, 'cardId'),
          reference: queryValue(req, 'reference'),
        }, { principal });
        json(res, result);
      } catch (error) {
        routeError(res, error);
      }
    },
  };
}
