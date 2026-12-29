// Which caller action each mutating HTTP route performs, for the caller rules and the journal. `settings.limits`,
// `process.*`, `state.reset` and `continuity.*` are refused for identified agent runs (principal.js; MAIN's own turn
// may restart, drain and release). `interface.theme` is refused for every caller but the owner's page. The other actions are recorded only. Previews, reads, UI layout, chats, goals, project tabs,
// review and card commands are not listed: they change no persistent settings or limits, and the board tool path
// records card changes itself. Settings-dependent routes (POST /api/settings, POST /api/state/commit,
// POST /api/state/reset) decide their action from the request and call runCallerAction themselves. MCP_CALLER_ACTIONS
// lists the board tool actions the MCP path records.
// A stop of a task or of a card's run by an agent run is decided and journaled by task-stop-scope.js. Card controls
// other than activate_runtime leave no other caller row and are listed as follow-ups in the route inventory test.

function limits(target) {
  return { action: 'settings.limits', target };
}

function record(target) {
  return { action: 'settings.write', target };
}

function replace(action) {
  return { action: 'process.replace', target: `desktop.${action}` };
}

function interfaceTheme(step) {
  return { action: 'interface.theme', target: `interface-theme.${step}` };
}

export const CALLER_ACTIONS = {
  'POST /api/settings/groups': limits('settings.groups'),
  'POST /api/settings/resource-policy': limits('resource-policy'),
  'POST /api/settings/capabilities': limits('POST /api/settings/capabilities'),
  'POST /api/capabilities/requests/decide': limits('POST /api/capabilities/requests/decide'),
  'POST /api/settings/config-history/rollback': limits('POST /api/settings/config-history/rollback'),
  'POST /api/agents/resource-group': limits('agents.resource-group'),
  'POST /api/settings/host-budget': limits('POST /api/settings/host-budget'),
  'POST /api/settings/host-resources': limits('POST /api/settings/host-resources'),
  'POST /api/settings/anthropic-gateway': limits('settings.anthropicGateway'),
  'POST /api/stop': { action: 'process.stop', target: 'portal' },
  'POST /api/restart': { action: 'process.restart', target: 'portal' },
  'POST /api/runtime/start-refused': { action: 'process.replace', target: 'portal.start' },
  'POST /api/runtime/continuity/drain': { action: 'continuity.drain', target: 'runtime' },
  'POST /api/runtime/continuity/release': { action: 'continuity.release', target: 'runtime' },
  'POST /api/runtime/continuity/desktop/discover': replace('discover'),
  'POST /api/runtime/continuity/desktop/plan': replace('plan'),
  'POST /api/runtime/continuity/desktop/defer': replace('defer'),
  'POST /api/runtime/continuity/desktop/stage': replace('stage'),
  'POST /api/runtime/continuity/desktop/stage-development': replace('stage-development'),
  'POST /api/runtime/continuity/desktop/start': replace('start'),
  'POST /api/interface-themes/approve': interfaceTheme('approve'),
  'POST /api/interface-themes/revoke': interfaceTheme('revoke'),
  'POST /api/interface-themes/attempts': interfaceTheme('start'),
  'POST /api/interface-themes/attempts/confirm': interfaceTheme('confirm'),
  'POST /api/interface-themes/attempts/abandon': interfaceTheme('abandon'),
  'POST /api/interface-themes/standard': interfaceTheme('standard'),
  'POST /api/workspaces/settings': record('POST /api/workspaces/settings'),
  'POST /api/workspaces/pin': record('POST /api/workspaces/pin'),
  'POST /api/workspaces/worktrees': record('POST /api/workspaces/worktrees'),
  'POST /api/workspaces/quarantine': record('POST /api/workspaces/quarantine'),
  'POST /api/workspaces/restore': record('POST /api/workspaces/restore'),
  'POST /api/workspaces/reconcile': record('POST /api/workspaces/reconcile'),
  'POST /api/cli/config': record('POST /api/cli/config'),
  'PUT /api/google-workspace/permissions': record('PUT /api/google-workspace/permissions'),
  'POST /api/google-workspace/client': record('POST /api/google-workspace/client'),
  'DELETE /api/google-workspace/client': record('DELETE /api/google-workspace/client'),
  'POST /api/google-workspace/authorize': record('POST /api/google-workspace/authorize'),
  'POST /api/google-workspace/sign-out': record('POST /api/google-workspace/sign-out'),
  'POST /api/settings/models': record('POST /api/settings/models'),
  'POST /api/settings/provider-auth/claude/login': record('POST /api/settings/provider-auth/claude/login'),
  'POST /api/model-pool/credentials': record('POST /api/model-pool/credentials'),
  'POST /api/marketplace/install': record('POST /api/marketplace/install'),
  'POST /api/marketplace/install-custom': record('POST /api/marketplace/install-custom'),
  'POST /api/marketplace/remove': record('POST /api/marketplace/remove'),
  'POST /api/marketplace/playwright': limits('POST /api/marketplace/playwright'),
  'POST /api/tracker-queue/pause': record('POST /api/tracker-queue/pause'),
  'POST /api/tracker-queue/resume': record('POST /api/tracker-queue/resume'),
  'POST /api/tracker-queue/restore': record('POST /api/tracker-queue/restore'),
  'POST /api/network-auth/approve': record('POST /api/network-auth/approve'),
  'POST /api/network-auth/reject': record('POST /api/network-auth/reject'),
  'POST /api/projects/open': record('POST /api/projects/open'),
  'POST /api/projects/update': record('POST /api/projects/update'),
  'POST /api/projects/remove': record('POST /api/projects/remove'),
  'POST /api/logs/clear': record('POST /api/logs/clear'),
  'POST /api/workflow-board/automation': record('POST /api/workflow-board/automation'),
  'POST /api/workflow-board/columns/define': record('POST /api/workflow-board/columns/define'),
  'POST /api/workflow-board/columns/update': record('POST /api/workflow-board/columns/update'),
  'POST /api/workflow-board/columns/delete': record('POST /api/workflow-board/columns/delete'),
  'POST /api/workflow-board/transitions/define': record('POST /api/workflow-board/transitions/define'),
  'POST /api/workflow-board/gates/define': record('POST /api/workflow-board/gates/define'),
  'POST /api/workflow-board/delete': record('POST /api/workflow-board/delete'),
  'POST /api/workflow-board/markdown/import': record('POST /api/workflow-board/markdown/import'),
  'POST /api/workflow-board/markdown/export': record('POST /api/workflow-board/markdown/export'),
  'POST /api/workflow-board/recovery/reconcile': record('POST /api/workflow-board/recovery/reconcile'),
  'POST /api/workflow-board/proposals/approve': record('POST /api/workflow-board/proposals/approve'),
  'POST /api/workflow-board/proposals/decide': record('POST /api/workflow-board/proposals/decide'),
};

const RECORD_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTROL_NAMES = Object.freeze(['pause', 'resume', 'drain', 'stop', 'maintenance', 'manual', 'recovery_only', 'arm']);

/**
 * Only a well-formed record id or a fixed placeholder enters the journal; request text never does.
 * @param {unknown} value
 * @param {string} omitted
 * @returns {string}
 */
export function recordIdOf(value, omitted) {
  if (value === undefined || value === null || value === '') return omitted;
  return typeof value === 'string' && RECORD_ID.test(value) ? value : 'invalid';
}

const boardTarget = args => `board:${recordIdOf(args?.boardId ?? args?.board_id, 'default')}`;
const columnTarget = args => `column:${recordIdOf(args?.columnId ?? args?.column_id, '?')}`;
const cardTarget = args => `card:${recordIdOf(args?.cardId ?? args?.card_id, '?')}`;
const controlOf = args => (CONTROL_NAMES.includes(args?.control) ? args.control : 'invalid');

export const MCP_CALLER_ACTIONS = Object.freeze({
  update_board: { action: 'settings.write', target: boardTarget },
  control_board: { action: 'settings.write', target: args => `${boardTarget(args)}:${controlOf(args)}` },
  update_column: { action: 'settings.write', target: columnTarget },
  define_column: { action: 'settings.write', target: columnTarget },
  delete_column: { action: 'settings.write', target: columnTarget },
  define_transition: { action: 'settings.write', target: boardTarget },
  define_gate: { action: 'settings.write', target: boardTarget },
  delete_item: { action: 'settings.write', target: cardTarget },
  reconcile: { action: 'settings.write', target: boardTarget },
  recovery: { action: 'settings.write', target: boardTarget },
  create_board: { action: 'settings.write', target: boardTarget },
});

const GROUP_LIMIT = Object.freeze({ action: 'settings.limits', target: 'settings.groups' });

/**
 * Child-server tools that write limit settings (resource groups), keyed by server then tool name.
 */
export const CHILD_TOOL_ACTIONS = Object.freeze({
  'agent-pool': Object.freeze({
    create_group: GROUP_LIMIT,
    delete_group: GROUP_LIMIT,
  }),
});

/**
 * @param {string} serverName
 * @param {string} toolName
 * @returns {{action: string, target: string}|null}
 */
export function childToolAction(serverName, toolName) {
  if (!Object.hasOwn(CHILD_TOOL_ACTIONS, serverName)) return null;
  let tools = CHILD_TOOL_ACTIONS[serverName];
  return Object.hasOwn(tools, toolName) ? tools[toolName] : null;
}

/**
 * The guarded action of a group tool by its bare name, whichever server carries it.
 * @param {string} toolName
 * @returns {{action: string, target: string}|null}
 */
export function guardedToolNamed(toolName) {
  for (let tools of Object.values(CHILD_TOOL_ACTIONS)) {
    if (Object.hasOwn(tools, toolName)) return tools[toolName];
  }
  return null;
}
