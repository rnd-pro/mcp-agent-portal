import { taskScopeOf } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { refusedTool, toolRefusalText } from '../../../packages/agent-pool-mcp/src/runner/tool-record.js';

export const INTERNAL_MCP_TOOL_SERVERS = new Set(['agent-pool']);

export const INTERNAL_MCP_TOOL_NAMES = new Set([
  'get_usage_guide',
  'delegate_task',
  'delegate_task_readonly',
  'mcp_agent-portal_delegate_task',
  'mcp_agent-portal_delegate_task_readonly',
  'consult_peer',
  'get_task_result',
  'cancel_task',
  'finish_task',
  'list_sessions',
  'list_tasks',
  'resolve_context',
  'list_skills',
  'get_skill_content',
  'create_skill',
  'delete_skill',
  'install_skill',
  'schedule_task',
  'list_schedules',
  'cancel_schedule',
  'get_scheduled_results',
  'create_pipeline',
  'run_pipeline',
  'list_pipelines',
  'get_pipeline_status',
  'cancel_pipeline',
  'signal_step_complete',
  'bounce_back',
  'create_group',
  'list_groups',
  'delete_group',
  'delegate_to_group',
  'send_message',
  'get_messages',
  'save_script',
  'list_scripts',
  'track_files',
  'untrack_files',
  'get_tracked_files',
  'list_workflows',
  'search_by_tags',
  'get_workflow_content',
  'get_board_state',
]);

export function isPublicMcpToolServer(serverName = '') {
  return !INTERNAL_MCP_TOOL_SERVERS.has(String(serverName || ''));
}

export function isInternalMcpToolName(name = '') {
  return INTERNAL_MCP_TOOL_NAMES.has(String(name || ''));
}

/**
 * The usable tools in a server's `tools/list` answer: one entry without a name must not break the list of every server.
 * @param {any} answer
 * @returns {any[]|null} null when the answer holds no list
 */
export function listedTools(answer) {
  if (!Array.isArray(answer?.tools)) return null;
  return answer.tools.filter(tool => typeof tool?.name === 'string'
    && (tool.description == null || typeof tool.description === 'string'));
}

export function filterPublicMcpTools(tools = []) {
  return tools.filter(tool => !isInternalMcpToolName(tool?.name));
}

// The tool record of a working role's run (resource-policy/tool-record.js); no other caller is bound by one here.
function bindingRecord(context) {
  let scope = context?.verifiedSlug ? taskScopeOf(context.verifiedScope) : null;
  return scope?.working ? scope.tools : null;
}

/**
 * The hub's tools without those the calling run cannot call.
 * @param {any[]} tools
 * @param {{verifiedSlug?: string, verifiedScope?: object}} [context] the verified caller
 * @returns {any[]}
 */
export function callableTools(tools, context) {
  let record = bindingRecord(context);
  return record ? tools.filter(tool => !refusedTool(record, tool.name)) : tools;
}

/**
 * Why the hub refuses a tool to the calling run by its tool record, or null.
 * @param {string} name
 * @param {{verifiedSlug?: string, verifiedScope?: object}} [context] the verified caller
 * @returns {string|null}
 */
export function hubToolRefusal(name, context) {
  let refused = refusedTool(bindingRecord(context), name);
  return refused ? `[Portal tools] ${toolRefusalText(name, refused)}` : null;
}

export function refusedToolResult(reason) {
  return {
    content: [{
      type: 'text',
      text: reason,
    }],
    isError: true,
  };
}

export function splitMcpHealthStatus(health = {}) {
  let publicHealth = {};
  let internalHealth = {};
  for (let [name, status] of Object.entries(health || {})) {
    if (isPublicMcpToolServer(name)) publicHealth[name] = status;
    else internalHealth[name] = status;
  }
  return { publicHealth, internalHealth };
}

export function internalMcpToolBlockedResult(name = '') {
  return {
    content: [{
      type: 'text',
      text: `Agent Pool tool \`${name}\` is internal to Agent Portal. Use Agent Portal chat orchestration tools such as \`create_chat\` and \`resume_chat\` instead.`,
    }],
    isError: true,
  };
}
