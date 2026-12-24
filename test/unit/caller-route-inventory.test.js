import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';
import { BROWSER_TOOL_ALLOWLIST } from '../../src/node/server/browser-tool-policy.js';

const SERVER_DIR = path.resolve('src/node/server');

const EXEMPT_ROUTES = Object.freeze({
  'POST /api/adapter/run': 'starts or inspects a run; changes no settings or limits',
  'POST /api/agent-portal/file': 'decides its action inside the handler (runCallerAction or guardToolCall)',
  'POST /api/agent-portal/open-library/install': 'decides its action inside the handler (runCallerAction)',
  'POST /api/audio/transcribe': 'starts or inspects a run; changes no settings or limits',
  'POST /api/chats/command': 'chat conversation; changes no settings or limits',
  'POST /api/chats/delete': 'chat conversation; changes no settings or limits',
  'POST /api/chats/get': 'chat conversation; changes no settings or limits',
  'POST /api/chats/message': 'chat conversation; changes no settings or limits',
  'POST /api/chats/messages/page': 'chat conversation; changes no settings or limits',
  'POST /api/chats/session': 'chat conversation; changes no settings or limits',
  'POST /api/compact-file': 'reads a file or record view',
  'POST /api/expand-file': 'reads a file or record view',
  'POST /api/file': 'reads a file or record view',
  'POST /api/goals': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/block': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/complete': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/delete': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/get': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/pause': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/queue': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/queue/apply': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/queue/clear': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/queue/list': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/resume': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/select': 'goal lifecycle; changes no settings or limits',
  'POST /api/goals/stop': 'goal lifecycle; changes no settings or limits',
  'POST /api/lint-file': 'reads a file or record view',
  'POST /api/mcp-call': 'decides its action inside the handler (runCallerAction or guardToolCall)',
  'POST /api/observe/improve': 'starts or inspects a run; changes no settings or limits',
  'POST /api/observe/inspect': 'starts or inspects a run; changes no settings or limits',
  'POST /api/observe/resume': 'starts or inspects a run; changes no settings or limits',
  'POST /api/observe/session': 'starts or inspects a run; changes no settings or limits',
  'POST /api/observe/stop': 'starts or inspects a run; changes no settings or limits',
  'POST /api/project-graph-metadata': 'reads a file or record view',
  'POST /api/projects/choose-folder': 'UI or project-tab state; layout only',
  'POST /api/projects/close': 'UI or project-tab state; layout only',
  'POST /api/projects/seen': 'UI or project-tab state; layout only',
  'POST /api/projects/tab': 'UI or project-tab state; layout only',
  'POST /api/projects/tabs/order': 'UI or project-tab state; layout only',
  'POST /api/raw-file': 'reads a file or record view',
  'POST /api/review/comment': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/comment/remove': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/comment/resolve': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/commit': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/head': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/preview': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/retry': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/sets': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/submit': 'project review comments and commits; changes no settings or limits',
  'POST /api/review/viewed': 'project review comments and commits; changes no settings or limits',
  'POST /api/runtime/continuity/desktop/defer': 'desktop release planning behind the owner runtime permission; stage, start and replace are recorded (defer is a follow-up)',
  'POST /api/runtime/continuity/desktop/discover': 'desktop release planning behind the owner runtime permission; stage, start and replace are recorded (defer is a follow-up)',
  'POST /api/runtime/continuity/desktop/plan': 'desktop release planning behind the owner runtime permission; stage, start and replace are recorded (defer is a follow-up)',
  'POST /api/runtime/continuity/desktop/status': 'desktop release planning behind the owner runtime permission; stage, start and replace are recorded (defer is a follow-up)',
  'POST /api/settings': 'decides its action inside the handler (runCallerAction or guardToolCall)',
  'POST /api/chats': 'decides its limits inside the handler (guardChatLimits); the chat limit fields are guarded, the rest is chat conversation',
  'POST /api/chats/run': 'decides its limits inside the handler (guardChatRequest before any cancel); a refused run is journaled as chat.run',
  'POST /api/chats/update': 'decides its limits inside the handler (guardChatLimits); the chat limit fields are guarded, the rest is chat conversation',
  'POST /api/settings/capabilities/preview': 'preview: computes a result and writes nothing',
  'POST /api/settings/config-history/preview': 'preview: computes a result and writes nothing',
  'POST /api/settings/models/refresh': 'refreshes the provider model catalogue cache; no limit or policy setting',
  'POST /api/settings/resource-policy/preview': 'preview: computes a result and writes nothing',
  'POST /api/state/commit': 'decides its action inside the handler (runCallerAction or guardToolCall)',
  'POST /api/state/reset': 'decides its action inside the handler (runCallerAction or guardToolCall)',
  'POST /api/state/tasks': 'reads a file or record view',
  'POST /api/ui': 'UI or project-tab state; layout only',
  'POST /api/workflow-board/card/controls/apply': 'decides its action inside the handler (runtime activation is process.replace); other card controls are not journaled, follow-up',
  'POST /api/workflow-board/card/controls/preview': 'preview: computes a result and writes nothing',
  'POST /api/workflow-board/cards': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/cards/comment': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/cards/commit': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/cards/commit-review': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/cards/reconcile-delivered': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/cards/reply': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/cards/update': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/control': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/decompose': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/dependencies/link': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/dependencies/unlink': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/enqueue': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/main': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/orchestrate': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/transition': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'POST /api/workflow-board/transitions': 'board card or orchestration command; board and column changes are journaled by the board tool path, card control is not an app or settings write',
  'PUT /api/chats/messages': 'chat conversation; changes no settings or limits',
});

const EXEMPT_TOOLS = Object.freeze({
  'project-graph/get_skeleton': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/get_focus_zone': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/get_ai_context': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/get_usage_guide': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/get_agent_instructions': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/get_custom_rules': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/check_custom_rules': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/get_framework_reference': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/graph_metadata': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/docs': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/jsdoc': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/testing': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/filters': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/db': 'read-only lookup, as its tool name states; no settings or limits',
  'agent-pool/list_tasks': 'read-only lookup, as its tool name states; no settings or limits',
  'agent-pool/get_task_result': 'read-only lookup, as its tool name states; no settings or limits',
  'agent-pool/list_groups': 'read-only lookup, as its tool name states; no settings or limits',
  'agent-pool/list_pipelines': 'read-only lookup, as its tool name states; no settings or limits',
  'agent-pool/list_workflows': 'read-only lookup, as its tool name states; no settings or limits',
  'agent-pool/get_workflow_content': 'read-only lookup, as its tool name states; no settings or limits',
  'agent-pool/get_tracked_files': 'read-only lookup, as its tool name states; no settings or limits',
  'project-graph/analyze': 'writes an analysis cache under the project; no settings or limits',
  'project-graph/compact': 'writes a project graph cache; no settings or limits',
  'project-graph/navigate': 'moves the UI focus; no settings or limits',
  'agent-pool/cancel_task': 'stops one task, not an app or settings write',
  'agent-pool/finish_task': 'ends one task, not an app or settings write',
  'agent-pool/consult_peer': 'asks a peer agent a question; no settings or limits',
  'agent-pool/run_pipeline': 'starts a pipeline run; no settings or limits',
  'agent-pool/untrack_files': 'removes file-tracking records; no settings, limits or approvals',
});

function routeKeysUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    let full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeKeysUnder(full);
    if (!entry.name.endsWith('.js')) return [];
    let source = fs.readFileSync(full, 'utf8');
    return [...source.matchAll(/'(POST|PUT|PATCH|DELETE) (\/[^']*)'/g)].map(match => match[0].slice(1, -1));
  });
}

describe('every mutating HTTP route is recorded or explicitly exempt', () => {
  let routes = [...new Set(routeKeysUnder(SERVER_DIR))].sort();

  it('finds the mutating routes it inventories', () => {
    assert.ok(routes.length > 100, `only ${routes.length} routes found`);
  });

  it('lists every mutating route in the action table or with a reason', () => {
    let unlisted = routes.filter(route => !Object.hasOwn(CALLER_ACTIONS, route) && !Object.hasOwn(EXEMPT_ROUTES, route));
    assert.deepEqual(unlisted, [], 'add a caller action or an exemption with a reason for each route');
  });

  it('keeps no exemption for a route that no longer exists', () => {
    let stale = Object.keys(EXEMPT_ROUTES).filter(route => !routes.includes(route));
    assert.deepEqual(stale, []);
  });

  it('keeps every exemption reasoned', () => {
    for (let [route, reason] of Object.entries(EXEMPT_ROUTES)) {
      assert.ok(reason.length > 20, route);
    }
  });
});

describe('every child tool on the browser allow-list is guarded or has a reason', () => {
  let allTools = Object.entries(BROWSER_TOOL_ALLOWLIST).flatMap(([server, tools]) => Object.keys(tools).map(tool => `${server}/${tool}`));

  it('gives each allow-listed tool a guard or a reason', async () => {
    let { CHILD_TOOL_ACTIONS } = await import('../../src/node/server/caller-actions.js');
    let unlisted = allTools.filter(key => {
      let [server, tool] = key.split('/');
      return !Object.hasOwn(CHILD_TOOL_ACTIONS[server] ?? {}, tool) && !Object.hasOwn(EXEMPT_TOOLS, key);
    });
    assert.deepEqual(unlisted, []);
  });
});
