/**
 * API routes for project history, chat management, and CLI configuration.
 * All data operations go through StateGraph (single source of truth).
 * @module api-routes-projects
 */
import { portalCycleEnabled } from '../ops/isolation.js';
import { getStateGraph } from '../state-graph.js';
import { INVALID_SESSION_ID_MESSAGE, validSessionId } from '../session-id.js';
import { mergeClientChatMessages } from '../chat-events/chat-event.js';
import { publicHistory } from '../chat-events/public-history.js';
import { updateChatSettings } from '../chat-events/config-events.js';
import { createProjectOrchestrators } from '../project-orchestrators.js';
import { chatWindow } from '../orchestration/chat-window.js';
import { mainDiagnosticContext } from '../orchestration/main-diagnostics.js';
import { hasPageHeaders, localPageWriteRefusal } from './network-auth.js';
import { localOwnerPage, runCallerAction } from './caller-audit.js';
import { resolveRequestCaller, verifiedRequestContext } from './agent-identity-resolver.js';
import { recordCreatedChat } from '../orchestration/chat-access.js';
import { CALLER_TYPE } from './principal.js';
import { guardChatLimits, requestedChatLimits } from './chat-limit-guard.js';
import { processHistory } from '../orchestration/process-history.js';
import { chatSummaries } from '../orchestration/chat-summaries.js';
import { taskHistory } from '../orchestration/task-history.js';
import { createChatLifecycle } from '../orchestration/chat-lifecycle.js';
import { projectTabsFor } from '../project-tabs.js';
import { workspaceKeyWarnings } from '../team-memory/project-rule.js';
import { workspaceKey } from '../team-memory/project-workspace.js';
import { projectTabSummary } from '../project-tab-summary.js';

/**
 * Parse JSON body from request.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
function parseBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => {
      body += c.toString();
      if (body.length > maxBytes) {
        req.destroy(new Error('Payload Too Large'));
        reject(new Error('Payload Too Large'));
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch (err) { reject(err); }
    });
  });
}

/** JSON response helper */
function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function parseOptionalInteger(value, name, { min = 0 } = {}) {
  if (value === undefined || value === null) return { value: undefined };
  let num = Number(value);
  if (!Number.isInteger(num) || num < min) {
    return { error: `${name} must be an integer >= ${min}` };
  }
  return { value: num };
}

/**
 * Build project/chat/CLI route map.
 * @param {{ proxyManager?: { broadcastMonitor?: Function }, stateGraph?: any, identityFor?: Function, teamMemory?: { memory?: any, root?: string|null } }} [deps]
 * @returns {Record<string, Function>}
 */
export function createProjectRoutes(deps = {}) {
  let { proxyManager = null, stateGraph = null } = deps;
  let cycle = portalCycleEnabled();
  let publicChat = chat => cycle ? publicHistory(chat) : chat;
  let getGraph = () => stateGraph || getStateGraph();
  let broadcastChatUpdate = (chatId) => {
    proxyManager?.broadcastMonitor?.({
      jsonrpc: '2.0',
      method: 'patch',
      params: { path: 'chats.updated', value: chatId },
    });
  };
  let broadcastChatCreated = (chat) => {
    proxyManager?.broadcastMonitor?.({
      jsonrpc: '2.0',
      method: 'patch',
      params: { path: 'chats.created', value: publicChat(chat) },
    });
  };
  let broadcastGoalUpdate = (goal) => {
    proxyManager?.broadcastMonitor?.({
      jsonrpc: '2.0',
      method: 'patch',
      params: { path: 'goals.updated', value: goal },
    });
    if (goal?.chatId) broadcastChatUpdate(goal.chatId);
  };

  return {
    // ── Project History ───────────────────────────────────
    'GET /api/projects/history': (req, res) => {
      let sg = getGraph();
      json(res, {
        projects: sg.getProjectHistory(),
        activeIds: projectTabsFor(sg).openIds(),
      });
    },

    // Per-project counts for the tabs and the project list (running, decision, error, unseen).
    'GET /api/projects/tabs/summary': (req, res) => {
      json(res, { summary: projectTabSummary(getGraph()) });
    },

    // Show a tab: by registry id (the project list, a link) or by path (the folder picker registers it).
    'POST /api/projects/open': async (req, res) => {
      try {
        let { id, name, path, color, cli } = await parseBody(req);
        let sg = getGraph();
        if (!id) {
          if (!path) return json(res, { error: 'Missing path' }, 400);
          id = sg.addProject({ name, path, color, cli }, 'http').id;
        }
        if (!projectTabsFor(sg).open(id, { by: 'owner', source: 'http' })) return json(res, { error: 'Unknown project' }, 404);
        json(res, { ok: true, id });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    // Hide a tab; the project's runs, chats, sessions and history stay as they are.
    'POST /api/projects/close': async (req, res) => {
      try {
        let { id } = await parseBody(req);
        if (!id) return json(res, { error: 'Missing id' }, 400);
        if (!projectTabsFor(getGraph()).hide(id, { by: 'owner', source: 'http' })) return json(res, { error: 'Unknown project' }, 404);
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/projects/tab': async (req, res) => {
      try {
        let { id, pinned } = await parseBody(req);
        if (!id || typeof pinned !== 'boolean') return json(res, { error: 'Missing id or pinned' }, 400);
        if (!projectTabsFor(getGraph()).setPinned(id, pinned)) return json(res, { error: 'Unknown project' }, 404);
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/projects/tabs/order': async (req, res) => {
      try {
        let { ids } = await parseBody(req);
        if (!Array.isArray(ids)) return json(res, { error: 'Missing ids' }, 400);
        json(res, { ok: true, ids: projectTabsFor(getGraph()).reorder(ids) });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/projects/seen': async (req, res) => {
      try {
        let { id, requestId, lookup } = await parseBody(req);
        if (!id) return json(res, { error: 'Missing id' }, 400);
        if (cycle && !requestId) return json(res, { error: 'Missing request ID' }, 400);
        let identity = deps.identityFor ? deps.identityFor(req) : 'local';
        if (!identity) return json(res, { error: 'Project access denied' }, 403);
        let receipt = projectTabsFor(getGraph()).markSeen(id, requestId, identity, lookup === true);
        if (receipt === false) return json(res, { error: 'Unknown project' }, 404);
        json(res, receipt === true ? { ok: true } : { ok: true, receipt });
      } catch (err) {
        json(res, { error: err.message }, err.status === 409 ? 409 : 400);
      }
    },

    'POST /api/projects/remove': async (req, res) => {
      try {
        let { id } = await parseBody(req);
        if (!id) return json(res, { error: 'Missing id' }, 400);
        let sg = getGraph();
        if (!sg.removeProject(id, 'http')) return json(res, { error: 'Unknown project' }, 404);
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/projects/update': async (req, res) => {
      try {
        let { id, ...updates } = await parseBody(req);
        if (!id) return json(res, { error: 'Missing id' }, 400);
        if ('teamMemoryKey' in updates) {
          // The key selects the project context whose standing permissions apply. A plain local request is refused; the
          // headers of the Portal page are not proof against a process that forges them.
          if (localPageWriteRefusal(req) || !hasPageHeaders(req)) return json(res, { error: 'Local owner required' }, 403);
          updates.teamMemoryKey = workspaceKey(updates.teamMemoryKey);
        }
        let sg = getGraph();
        if (!sg.updateProject(id, updates, 'http')) return json(res, { error: 'Unknown project' }, 404);
        let warnings = updates.teamMemoryKey
          ? await workspaceKeyWarnings(sg.get('projects'), id, deps.teamMemory)
          : [];
        if ('archived' in updates || 'archivedAt' in updates) {
          let archived = Boolean(updates.archived ?? updates.archivedAt);
          let lifecycle = createChatLifecycle({ stateGraph: sg });
          for (let project of createProjectOrchestrators({ stateGraph: sg }).list()) {
            if (project.projectId === id) lifecycle.setProjectArchived(project.chatId, archived);
          }
        }
        json(res, { ok: true, ...(warnings.length ? { warnings } : {}) });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    // ── CLI Config ────────────────────────────────────────
    'GET /api/cli/config': (req, res) => {
      let sg = getGraph();
      let projects = sg.getProjectHistory();
      let projectCli = {};
      for (let p of projects) {
        if (p.cli) projectCli[p.id] = p.cli;
      }
      json(res, {
        global: sg.getGlobalCli(),
        projects: projectCli,
      });
    },

    'POST /api/cli/config': async (req, res) => {
      try {
        let { global: globalCli, projectId, cli } = await parseBody(req);
        let sg = getGraph();
        if (projectId && cli && !sg.updateProject(projectId, { cli }, 'http')) return json(res, { error: 'Unknown project' }, 404);
        if (globalCli) sg.setGlobalCli(globalCli, 'http');
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    // ── Chats ─────────────────────────────────────────────
    'GET /api/chats/process-history': (req, res) => {
      let params = new URL(req.url, 'http://localhost').searchParams;
      let graph = getGraph();
      let history = processHistory(graph, { projectId: params.get('projectId'), cardId: params.get('cardId') });
      if (params.has('compact')) {
        let pack = event => [event.ts, event.type, event.messageIndex, event.name, event.status, event.end, event.chatId];
        history.events = history.events.map(pack);
        for (let run of history.runs) run.events = run.events.map(pack);
      }
      json(res, history);
    },

    'GET /api/chats': (req, res) => {
      json(res, { chats: publicChat(chatSummaries(getGraph(), proxyManager)) });
    },

    'GET /api/goals': (req, res) => {
      let url = new URL(req.url, 'http://localhost');
      let sg = getGraph();
      json(res, {
        goals: sg.listChatGoals({
          chatId: url.searchParams.get('chatId') || null,
          projectId: url.searchParams.get('projectId') || null,
          status: url.searchParams.get('status') || null,
        }),
      });
    },

    'POST /api/goals': async (req, res) => {
      try {
        let body = await parseBody(req);
        if (!body.title) return json(res, { error: 'Missing title' }, 400);
        let sg = getGraph();
        let goal = sg.createChatGoal(body, 'http');
        broadcastGoalUpdate(goal);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/get': async (req, res) => {
      try {
        let { goalId, id } = await parseBody(req);
        let sg = getGraph();
        let goal = sg.getChatGoal(goalId || id);
        if (!goal) return json(res, { error: 'Goal not found' }, 404);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/select': async (req, res) => {
      try {
        let { chatId, goalId } = await parseBody(req);
        if (!chatId) return json(res, { error: 'Missing chatId' }, 400);
        let sg = getGraph();
        let goal = sg.selectChatGoal(chatId, goalId || null, 'http');
        if (goal) broadcastGoalUpdate(goal);
        else broadcastChatUpdate(chatId);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/block': async (req, res) => {
      try {
        let { goalId, id, reason } = await parseBody(req);
        if (!(goalId || id) || !reason) return json(res, { error: 'Missing goalId or reason' }, 400);
        let sg = getGraph();
        let goal = sg.updateChatGoal(goalId || id, { status: 'blocked', reason }, 'http');
        if (!goal) return json(res, { error: 'Goal not found' }, 404);
        broadcastGoalUpdate(goal);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/pause': async (req, res) => {
      try {
        let { goalId, id, reason } = await parseBody(req);
        if (!(goalId || id)) return json(res, { error: 'Missing goalId' }, 400);
        let sg = getGraph();
        let goal = sg.updateChatGoal(goalId || id, { status: 'paused', reason: reason || 'Paused by user' }, 'http');
        if (!goal) return json(res, { error: 'Goal not found' }, 404);
        broadcastGoalUpdate(goal);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/resume': async (req, res) => {
      try {
        let { goalId, id } = await parseBody(req);
        if (!(goalId || id)) return json(res, { error: 'Missing goalId' }, 400);
        let sg = getGraph();
        let goal = sg.updateChatGoal(goalId || id, { status: 'active' }, 'http');
        if (!goal) return json(res, { error: 'Goal not found' }, 404);
        broadcastGoalUpdate(goal);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/stop': async (req, res) => {
      try {
        let { goalId, id, reason } = await parseBody(req);
        if (!(goalId || id)) return json(res, { error: 'Missing goalId' }, 400);
        let sg = getGraph();
        let goal = sg.updateChatGoal(goalId || id, { status: 'completed', reason: reason || 'Stopped by user' }, 'http');
        if (!goal) return json(res, { error: 'Goal not found' }, 404);
        broadcastGoalUpdate(goal);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/complete': async (req, res) => {
      try {
        let { goalId, id, reason } = await parseBody(req);
        if (!(goalId || id)) return json(res, { error: 'Missing goalId' }, 400);
        let sg = getGraph();
        let goal = sg.updateChatGoal(goalId || id, { status: 'completed', reason }, 'http');
        if (!goal) return json(res, { error: 'Goal not found' }, 404);
        broadcastGoalUpdate(goal);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/delete': async (req, res) => {
      try {
        let { goalId, id } = await parseBody(req);
        if (!(goalId || id)) return json(res, { error: 'Missing goalId' }, 400);
        let sg = getGraph();
        let goal = sg.deleteChatGoal(goalId || id, 'http');
        if (!goal) return json(res, { error: 'Goal not found' }, 404);
        broadcastGoalUpdate(goal);
        json(res, { ok: true, goal });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    // Fresh-install reset: wipe all runtime/cache state (boards, cards, chats,
    // goals, tasks, runs, queue, layouts) plus on-disk chat files. The board
    // read path re-creates the default board. Settings are preserved unless the
    // caller passes keepSettings:false.
    'POST /api/state/reset': async (req, res) => {
      try {
        let body = {};
        try { body = await parseBody(req); } catch { body = {}; }
        let keepSettings = body?.keepSettings !== false;
        await runCallerAction({
          stateGraph: getGraph(),
          req,
          res,
          action: 'state.reset',
          target: keepSettings ? 'state.reset' : 'state.reset+settings',
        }, () => {
          let result = getGraph().resetToFreshInstall({ keepSettings });
          proxyManager?.broadcastMonitor?.({
            jsonrpc: '2.0',
            method: 'patch',
            params: { path: 'state.reset', value: { keepSettings } },
          });
          json(res, { ok: true, ...result });
        });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/queue': async (req, res) => {
      try {
        let { goalId, id, text, delivery, status } = await parseBody(req);
        if (!(goalId || id) || !text) return json(res, { error: 'Missing goalId or text' }, 400);
        let sg = getGraph();
        let result = sg.enqueueChatGoalMessage(goalId || id, {
          text,
          delivery: delivery || 'after',
          status: status || 'queued',
          createdBy: 'http',
        }, 'http');
        if (!result) return json(res, { error: 'Goal not found or message empty' }, 404);
        broadcastGoalUpdate(result.goal);
        json(res, { ok: true, goal: result.goal, message: result.item });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/queue/list': async (req, res) => {
      try {
        let { goalId, id, delivery, status } = await parseBody(req);
        if (!(goalId || id)) return json(res, { error: 'Missing goalId' }, 400);
        let sg = getGraph();
        let messages = sg.listChatGoalQueue(goalId || id, {
          delivery: delivery || null,
          status: status || 'queued',
        });
        if (!messages) return json(res, { error: 'Goal not found' }, 404);
        json(res, { ok: true, messages });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/queue/apply': async (req, res) => {
      try {
        let { goalId, id, messageId, message_id } = await parseBody(req);
        if (!(goalId || id) || !(messageId || message_id)) {
          return json(res, { error: 'Missing goalId or messageId' }, 400);
        }
        let sg = getGraph();
        let result = sg.updateChatGoalQueueMessage(
          goalId || id,
          messageId || message_id,
          { status: 'applied' },
          'http',
        );
        if (!result) return json(res, { error: 'Queued goal message not found' }, 404);
        broadcastGoalUpdate(result.goal);
        json(res, { ok: true, goal: result.goal, message: result.item });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/goals/queue/clear': async (req, res) => {
      try {
        let { goalId, id, status } = await parseBody(req);
        if (!(goalId || id)) return json(res, { error: 'Missing goalId' }, 400);
        let sg = getGraph();
        let result = sg.clearChatGoalQueue(goalId || id, { status: status || 'queued' }, 'http');
        if (!result) return json(res, { error: 'Goal not found' }, 404);
        broadcastGoalUpdate(result.goal);
        json(res, { ok: true, goal: result.goal, cleared: result.cleared });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/chats': async (req, res) => {
      try {
        let opts = await parseBody(req);
        let sg = getGraph();
        let context = verifiedRequestContext(req, { ownPage: localOwnerPage });
        let chatLimit = guardChatLimits({
          sg,
          caller: context.caller,
          projectId: opts.project_id ?? opts.projectId ?? null,
          requested: requestedChatLimits(opts),
        });
        if (chatLimit) return json(res, { error: chatLimit.error, refusal: chatLimit.refusal }, 403);
        let result = sg.createChat(opts, 'http');
        recordCreatedChat(sg, result.id, context);
        let chat = sg.getChat(result.id);
        if (chat) broadcastChatCreated(chat);
        json(res, { ok: true, id: result.id, ...(cycle ? { control: sg.sessionControl(result.id) } : {}) });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/chats/get': async (req, res) => {
      try {
        let { chatId, id, includeMessages = true } = await parseBody(req);
        let targetChatId = chatId || id;
        if (!targetChatId) return json(res, { error: 'Missing chatId' }, 400);
        let sg = getGraph();
        let source = (cycle || !includeMessages) && sg.readChatSnapshot ? sg.readChatSnapshot(targetChatId) : sg.getChat(targetChatId);
        if (!source) return json(res, { error: 'Chat not found' }, 404);
        let chat = { ...source };
        if (chat.activeGoalId) chat.activeGoal = sg.getChatGoal(chat.activeGoalId);
        if (includeMessages === false) {
          let { messages = [], ...meta } = chat;
          return json(res, { ...publicChat(meta), messageCount: messages.length });
        }
        json(res, publicChat(chat));
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/chats/messages/page': async (req, res) => {
      try {
        let request = await parseBody(req);
        let { chatId, id, offset, before, limit, selection } = request;
        let targetChatId = chatId || id;
        if (!targetChatId) return json(res, { error: 'Missing chatId' }, 400);
        if (selection === 'main-diagnostics') {
          if (localPageWriteRefusal(req)) return json(res, { error: 'Local owner required' }, 403);
          let sg = getGraph();
          if (sg.get('orchestrationMain')?.chatId !== targetChatId) {
            return json(res, { error: 'Workspace Coordinator not found' }, 404);
          }
          return json(res, { ok: true, diagnostics: mainDiagnosticContext(sg, targetChatId) });
        }
        let parsedOffset = parseOptionalInteger(offset, 'offset');
        if (parsedOffset.error) return json(res, { error: parsedOffset.error }, 400);
        let parsedBefore = parseOptionalInteger(before, 'before');
        if (parsedBefore.error) return json(res, { error: parsedBefore.error }, 400);
        let parsedLimit = parseOptionalInteger(limit, 'limit', { min: 1 });
        if (parsedLimit.error) return json(res, { error: parsedLimit.error }, 400);
        let sg = getGraph();
        if (request.window === true) {
          let registry = createProjectOrchestrators({ stateGraph: sg });
          let record = registry.list().find(item => item.chatId === targetChatId || item.previousChatIds?.includes(targetChatId));
          let page = chatWindow(sg, record?.chatId ?? targetChatId, record, {
            ...request, before: parsedBefore.value, limit: parsedLimit.value,
          });
          if (!page) return json(res, { error: 'Chat or tool no longer available' }, 404);
          let visible = publicChat(page);
          if (cycle) visible.control = sg.sessionControl(record?.chatId ?? targetChatId);
          return json(res, { ok: true, ...visible });
        }
        let main = selection === 'main' && sg.get('orchestrationMain')?.chatId === targetChatId;
        let scoped = typeof selection === 'string' && createProjectOrchestrators({ stateGraph: sg }).findByChat(targetChatId);
        let page = sg.getChatMessagePage(targetChatId, {
          ...(main ? { select: messages => messages.filter(message => !['system', 'tool', 'thinking'].includes(message.role)
            && (message.role !== 'event' || ['intake', 'stage_transition', 'needs_decision', 'card_wait', 'consultation', 'handoff', 'dependency'].includes(message.type))) } : {}),
          ...(scoped ? { select: messages => taskHistory(sg).select(targetChatId, messages, selection) } : {}),
          offset: parsedOffset.value,
          before: parsedBefore.value,
          limit: parsedLimit.value,
        });
        if (!page) return json(res, { error: 'Chat not found' }, 404);
        json(res, { ok: true, ...publicChat(page) });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/chats/command': async (req, res) => {
      if (!cycle) return json(res, { error: 'Journal commands disabled.' }, 404);
      try {
        let command = await parseBody(req);
        let identity = deps.identityFor ? deps.identityFor(req) : 'local';
        let answer = getGraph().chatCommand(command, identity);
        if (!answer.replayed) broadcastChatUpdate(command.chatId);
        json(res, answer);
      } catch (error) {
        json(res, { ok: false, error: error.message }, error.status ?? 400);
      }
    },

    'POST /api/chats/message': async (req, res) => {
      if (cycle) return json(res, { error: 'Use a scoped user/message command.' }, 409);
      try {
        let { chatId, role, text } = await parseBody(req);
        if (!chatId || !role || !text) return json(res, { error: 'Missing chatId, role, or text' }, 400);
        let sg = getGraph();
        sg.appendChatMessage(chatId, { role, text });
        broadcastChatUpdate(chatId);
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'PUT /api/chats/messages': async (req, res) => {
      if (cycle) return json(res, { error: 'Client history replacement is disabled.' }, 405);
      try {
        let { chatId, messages } = await parseBody(req);
        if (!chatId || !Array.isArray(messages)) return json(res, { error: 'Missing chatId or messages array' }, 400);
        // Strip transient system status messages before persisting
        let cleaned = messages.filter(m => {
          if (m.role !== 'system') return true;
          let t = m.text || '';
          return !t.startsWith('⏳') && !t.startsWith('✅') && !t.startsWith('⚠️') && t !== 'Processing...';
        });
        let sg = getGraph();
        let stored = sg.getChat(chatId);
        // Server-written events and run messages the client's list does not know survive (chat-event.js).
        if (stored) sg.replaceChatMessages(chatId, mergeClientChatMessages(stored.messages, cleaned));
        broadcastChatUpdate(chatId);
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/chats/update': async (req, res) => {
      try {
        let { id, ...updates } = await parseBody(req);
        if (!id) return json(res, { error: 'Missing id' }, 400);
        let sg = getGraph();
        let stored = sg.getChat(id) ?? {};
        let caller = resolveRequestCaller(req, { ownPage: localOwnerPage });
        if (updates.parentChatId !== undefined && caller.type !== CALLER_TYPE.OWNER_PAGE) {
          return json(res, { error: 'Only the owner page changes the parent of a chat.' }, 403);
        }
        let chatLimit = guardChatLimits({
          sg,
          caller,
          projectId: stored.projectId ?? null,
          chatId: id,
          stored,
          requested: requestedChatLimits(updates),
        });
        if (chatLimit) return json(res, { error: chatLimit.error, refusal: chatLimit.refusal }, 403);
        updateChatSettings(getGraph(), id, updates, 'http');
        broadcastChatUpdate(id);
        json(res, { ok: true, ...(cycle ? { control: getGraph().sessionControl(id) } : {}) });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/chats/delete': async (req, res) => {
      try {
        let { id } = await parseBody(req);
        if (!id) return json(res, { error: 'Missing id' }, 400);
        let sg = getGraph();
        sg.deleteChat(id, 'http');
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/chats/session': async (req, res) => {
      if (cycle) return json(res, { error: 'Provider sessions are managed by the server.' }, 405);
      try {
        let { chatId, sessionId } = await parseBody(req);
        if (!chatId || !sessionId) return json(res, { error: 'Missing chatId or sessionId' }, 400);
        if (!validSessionId(sessionId)) return json(res, { error: INVALID_SESSION_ID_MESSAGE }, 400);
        let sg = getGraph();
        sg.updateChatSession(chatId, sessionId);
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },
  };
}
