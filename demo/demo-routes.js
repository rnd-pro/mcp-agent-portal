/**
 * demo-routes.js - The answers of the demo to every /api request of the main views, by method and path.
 */
import {
  adapterTypes,
  chatMessagePage,
  chats,
  cliConfig,
  flywheelStats,
  getChatById,
  groups,
  instances,
  pipelines,
  projectHistory,
  skeleton,
  skills,
  toolsByServer,
  workflows,
} from './mock-data.js';
import { agents, boardCard, boardProjection, moveBoardCard } from './mock-board.js';
import { demoGitChanges, demoGitDiff } from './mock-git-changes.js';
import {
  demoHost,
  demoInterfaceThemes,
  demoModels,
  demoNetworkAccess,
  demoRuntimeServer,
  demoRuntimeSummary,
  demoSettings,
  mergeDemoSettings,
} from './mock-settings.js';
import { readSource, readSourceDocs, sourcePath } from './mock-sources.js';

/** @typedef {{ url: URL, body: Record<string, any> }} DemoRequest */
/** @typedef {{ data: any, status?: number }} DemoAnswer */

/**
 * @param {any} data
 * @param {number} [status]
 * @returns {DemoAnswer}
 */
function answer(data, status = 200) {
  return {
    data,
    status,
  };
}

/** @param {string} error */
function notFound(error) {
  return answer({ error }, 404);
}

function unavailable() {
  return notFound('Unavailable in public demo mode');
}

/** @param {any} value */
function toolText(value) {
  return answer({
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify(value),
        },
      ],
    },
  });
}

let savedSettings = {};
let hostBudget = 100;

function settings() {
  return demoSettings(savedSettings);
}

/** @param {string[]} [taskIds] */
function taskStates(taskIds = []) {
  return Object.fromEntries(taskIds.map(id => [id, {
    status: 'done',
    startedAt: Date.now() - 60_000,
    updatedAt: Date.now() - 5_000,
    chatId: id,
    chatName: getChatById(id)?.name ?? id,
    eventCount: getChatById(id)?.messages.length ?? 0,
  }]));
}

/** @type {Record<string, (args: Record<string, any>) => any>} */
const TOOLS = {
  get_skeleton: () => skeleton,
  list_skills: () => skills,
  async compact(args) {
    let path = sourcePath(String(args.path ?? ''));
    return { code: await readSource(path) ?? `// ${path} is not part of the demo` };
  },
  async docs(args) {
    let path = sourcePath(String(args.file || args.path || ''));
    return { content: await readSourceDocs(path) ?? `Documentation not found for ${path}` };
  },
  analyze: args => ({
    summary: `Analysis of ${args.path}: Code appears healthy.`,
    details: 'Detailed AST metrics are unavailable in the demo.',
  }),
  navigate: args => ({
    usages: [],
    definitions: [],
    message: `Navigation to ${args.symbol} is mocked.`,
  }),
  get_tracked_files: () => ({
    tracked_files: [
      'src/node/proxy/mcp-proxy.js',
      'web/app.js',
    ],
  }),
};

/** @type {Record<string, (request: DemoRequest) => DemoAnswer | Promise<DemoAnswer>>} */
const MCP_METHODS = {
  'tools/list': ({ body }) => answer({
    tools: toolsByServer[body.serverName] || toolsByServer['project-graph'] || [],
  }),
  async 'tools/call'({ body }) {
    let { name, arguments: args = {} } = body.params || {};
    return toolText(TOOLS[name] ? await TOOLS[name](args) : {
      ok: true,
      tool: name,
      args,
    });
  },
  'resources/list': () => answer({ resources: [] }),
};

/** @type {Record<string, (request: DemoRequest) => DemoAnswer | Promise<DemoAnswer>>} */
const ROUTES = {
  'GET /api/instances': () => answer(instances),
  'GET /api/projects/history': () => answer(projectHistory),
  'GET /api/projects/tabs/summary': () => answer({ summary: {} }),
  'GET /api/ui': () => answer({}),
  'GET /api/theme-gallery': () => answer({}),
  'GET /api/theme-gallery/picture': unavailable,
  'GET /api/interface-themes': () => answer(demoInterfaceThemes()),
  'POST /api/interface-themes/approve': unavailable,
  'POST /api/interface-themes/revoke': unavailable,
  'POST /api/interface-themes/attempts': unavailable,
  'POST /api/interface-themes/attempts/confirm': unavailable,
  'POST /api/interface-themes/attempts/abandon': unavailable,
  // The demo always shows the standard interface: the way back has nothing to clear.
  'POST /api/interface-themes/standard': () => answer({
    ok: true,
    clearedAttemptThemeId: null,
  }),
  'GET /api/cli/config': () => answer(cliConfig),
  'GET /api/adapter/types': () => answer(adapterTypes),
  'GET /api/agents': () => answer({ agents }),
  'GET /api/flywheel/stats': () => answer(flywheelStats),
  'GET /api/skills': () => answer({ skills }),
  'GET /api/workflows': () => answer({ workflows }),
  'GET /api/pipelines': () => answer({ pipelines }),
  'GET /api/groups': () => answer({ groups }),
  'POST /api/mcp-call': request => MCP_METHODS[request.body.method]?.(request) ?? toolText({}),
  'POST /api/state/tasks': ({ body }) => answer({ tasks: taskStates(body.taskIds) }),

  'GET /api/chats': () => answer({ chats: chats.map(({ messages, ...chat }) => chat) }),
  'POST /api/chats': () => answer({
    ok: true,
    id: `chat-new-${Date.now()}`,
  }),
  'POST /api/chats/get'({ body }) {
    let chat = getChatById(body.id);
    if (!chat) return notFound('Chat not found');
    if (body.includeMessages !== false) return answer(chat);
    let { messages, ...meta } = chat;
    return answer({
      ...meta,
      messageCount: messages.length,
    });
  },
  'POST /api/chats/messages/page'({ body }) {
    let chat = getChatById(body.chatId || body.id);
    return chat ? answer(chatMessagePage(chat, body)) : notFound('Chat not found');
  },

  'GET /api/workflow-board': ({ url }) => answer({
    ok: true,
    projection: boardProjection(url.searchParams.get('projectId')),
  }),
  'GET /api/workflow-board/card'({ url }) {
    let card = boardCard(url.searchParams.get('cardId'));
    return card ? answer({
      ok: true,
      card,
    }) : notFound('Card not found');
  },
  'GET /api/workflow-board/card/controls': ({ url }) => answer({
    ok: true,
    cardId: url.searchParams.get('cardId'),
    version: boardCard(url.searchParams.get('cardId'))?.version ?? 1,
    actions: [],
    handoff: null,
    audit: null,
  }),
  'POST /api/workflow-board/transitions'({ body }) {
    let card = moveBoardCard(body.cardId, body.toColumnId);
    return card ? answer({
      ok: true,
      card,
    }) : notFound('Card not found');
  },
  'GET /api/artifacts': () => answer({
    ok: true,
    artifacts: [],
  }),
  'GET /api/tracker-queue/status': () => answer({ queue: { running: false } }),

  'GET /api/git/changes': () => answer(demoGitChanges()),
  'GET /api/git/diff'({ url }) {
    let diff = demoGitDiff({
      path: url.searchParams.get('path'),
      area: url.searchParams.get('area'),
    });
    return answer(diff, diff.error ? 404 : 200);
  },

  'GET /api/settings': () => answer(settings()),
  'POST /api/settings'({ body }) {
    savedSettings = mergeDemoSettings(savedSettings, body);
    return answer({
      ok: true,
      settings: settings(),
    });
  },
  'GET /api/settings/models': () => answer(demoModels()),
  'GET /api/settings/provider-auth': () => answer({ providerAuth: demoModels().providerAuth }),
  'GET /api/settings/config-history': () => answer({
    backups: [],
    history: [],
    current: null,
    versions: [],
  }),
  'GET /api/model-pool/credentials': () => answer({ enabled: false }),
  // The answer of a Portal without the plugin.
  'GET /api/google-workspace/status': () => answer({ error: 'The google-workspace plugin is off' }, 503),
  'GET /api/network-auth/pending': () => answer({ pending: [] }),
  'GET /api/server-status': () => answer(demoRuntimeServer()),
  'GET /api/runtime': () => answer(demoRuntimeSummary()),
  'GET /api/runtime/host': () => answer(demoHost(hostBudget)),
  'POST /api/settings/host-budget'({ body }) {
    hostBudget = Number(body.percent);
    return answer({ ok: true });
  },
  'GET /api/settings/groups': () => answer({
    active: null,
    presets: [],
    groups: [],
  }),
  'GET /api/workspaces': () => answer({
    ok: true,
    items: [],
    usage: {
      usedBytes: 0,
      reclaimableBytes: 0,
      diskLimitBytes: 0,
      overLimit: false,
    },
  }),
  'GET /api/runtime/continuity': () => answer({
    identity: {
      commit: null,
      version: 'demo',
      stateSchema: 1,
      generation: null,
    },
    health: {
      ok: true,
      checks: [],
    },
  }),
  // No desktop application: the version menu stays hidden.
  'GET /api/runtime/continuity/desktop': () => answer({
    identity: null,
    offer: null,
    managed: false,
    trusted: true,
    checkedAt: null,
    error: null,
  }),
  'GET /api/runtime/environment': () => answer({
    ok: true,
    synthetic: false,
  }),
  'GET /api/project-info': () => answer({
    name: 'mcp-agent-portal',
    path: '/workspace/agent-portal',
    agents: 2,
    pid: null,
    networkAccess: demoNetworkAccess(),
  }),
};

// Writes the demo accepts and does not keep.
const ACCEPTED_WRITES = new Set([
  '/api/ui',
  '/api/state/commit',
  '/api/projects/open',
  '/api/projects/close',
  '/api/projects/remove',
  '/api/projects/update',
  '/api/projects/seen',
  '/api/projects/tab',
  '/api/projects/tabs/order',
  '/api/chats/delete',
  '/api/chats/message',
  '/api/chats/messages',
  '/api/chats/session',
  '/api/chats/update',
  '/api/workflow-board/main',
]);

/**
 * @param {string} method
 * @param {URL} url
 * @param {Record<string, any>} body
 * @returns {Promise<DemoAnswer>}
 */
export async function answerDemoRequest(method, url, body) {
  let route = ROUTES[`${method} ${url.pathname}`];
  if (route) {
    return route({
      url,
      body,
    });
  }
  let read = method === 'GET';
  if (read || !ACCEPTED_WRITES.has(url.pathname)) console.error(`[demo] No answer for ${method} ${url.pathname}`);
  return read ? notFound('Not found (demo)') : answer({ ok: true });
}
