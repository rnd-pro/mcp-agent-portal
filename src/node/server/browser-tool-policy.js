// What a browser may call on the MCP servers behind the Portal (POST /api/mcp-call, and browser-origin tool
// calls on /mcp). The list is seeded from the calls the Portal UI makes, plus the read-only actions of Project
// Graph. Project Graph actions that write source files, documentation, settings or checklists are absent, so
// they stay reachable only to agents and local clients. Agent Pool entries are the actions the UI already
// offers (groups, pipelines, task controls); they change pool state, never project files.
import path from 'node:path';
import { knownProjectRoots, portalContainmentContext, resolveContainedPath } from './project-containment.js';

const ANY_ACTION = '*';

/** @type {Record<string, Record<string, string | string[]>>} server -> tool -> allowed actions */
export const BROWSER_TOOL_ALLOWLIST = {
  'project-graph': {
    get_skeleton: ANY_ACTION,
    get_focus_zone: ANY_ACTION,
    get_ai_context: ANY_ACTION,
    get_usage_guide: ANY_ACTION,
    get_agent_instructions: ANY_ACTION,
    get_custom_rules: ANY_ACTION,
    check_custom_rules: ANY_ACTION,
    get_framework_reference: ANY_ACTION,
    graph_metadata: [
      'get',
      'validate',
    ],
    navigate: [
      'expand',
      'deps',
      'usages',
      'call_chain',
      'sub_projects',
    ],
    analyze: [
      'dead_code',
      'similar_functions',
      'complexity',
      'large_files',
      'outdated_patterns',
      'full_analysis',
      'analysis_summary',
      'undocumented',
    ],
    compact: [
      'compact_file',
      'expand_file',
      'get_mode',
    ],
    docs: [
      'get',
      'check_stale',
      'validate_contracts',
    ],
    jsdoc: [
      'check_consistency',
      'check_types',
    ],
    testing: [
      'pending',
      'summary',
    ],
    filters: [
      'get',
    ],
    db: [
      'schema',
      'table_usage',
      'dead_tables',
    ],
  },
  'agent-pool': {
    list_tasks: ANY_ACTION,
    get_task_result: ANY_ACTION,
    cancel_task: ANY_ACTION,
    finish_task: ANY_ACTION,
    consult_peer: ANY_ACTION,
    list_groups: ANY_ACTION,
    create_group: ANY_ACTION,
    delete_group: ANY_ACTION,
    list_pipelines: ANY_ACTION,
    run_pipeline: ANY_ACTION,
    list_workflows: ANY_ACTION,
    get_workflow_content: ANY_ACTION,
    get_tracked_files: ANY_ACTION,
    untrack_files: ANY_ACTION,
  },
};

/** Methods a browser may send to any server; `tools/call` is checked against the allow-list. */
const BROWSER_METHODS = new Set([
  'tools/list',
  'tools/call',
]);

/** Tool arguments that name a file system location; each must stay inside the registered project roots. */
const PATH_ARGUMENTS = [
  'path',
  'filePath',
  'cwd',
];

/**
 * @param {unknown} serverName
 * @param {unknown} method
 * @param {any} params
 * @returns {string|null} refusal reason, null when the call is on the allow-list
 */
export function browserToolRefusal(serverName, method, params) {
  if (!BROWSER_METHODS.has(String(method))) return `method ${method} is not available to the browser`;
  if (method !== 'tools/call') return null;
  let tools = BROWSER_TOOL_ALLOWLIST[String(serverName)];
  let toolName = String(params?.name || '');
  let allowed = tools && Object.hasOwn(tools, toolName) ? tools[toolName] : null;
  if (!allowed) return `tool ${serverName}/${toolName} is not available to the browser`;
  if (allowed === ANY_ACTION) return null;
  let action = params?.arguments?.action;
  return allowed.includes(action) ? null : `action ${toolName}.${action} is not available to the browser`;
}

/**
 * @param {any} args
 * @param {{ stateGraph?: any, projectRoot: string }} context
 * @returns {string}
 */
function projectBase(args, context) {
  if (!args?.projectId) return context.projectRoot;
  let project = context.stateGraph?.getProjectHistory?.().find((item) => item.id === args.projectId);
  if (!project?.path) throw new Error(`Unknown project: ${args.projectId}`);
  return project.path;
}

/**
 * Refuses a tool call whose path arguments leave the registered project roots. `file` is relative to `path`.
 * @param {any} params - JSON-RPC params of a `tools/call`
 * @param {{ stateGraph?: any, projectRoot: string }} context
 * @returns {Promise<string|null>}
 */
export async function toolPathRefusal(params, context) {
  let args = params?.arguments;
  if (!args || typeof args !== 'object') return null;
  let roots = knownProjectRoots(context);
  let base;
  try {
    base = projectBase(args, context);
  } catch (error) {
    return error.message;
  }
  for (let key of PATH_ARGUMENTS) {
    if (args[key] === undefined) continue;
    let contained = await resolveContainedPath(args[key], { roots, base });
    if (!contained.ok) return `${key}: ${contained.reason}`;
  }
  if (args.file !== undefined) {
    let fileBase = typeof args.path === 'string' ? path.resolve(base, args.path) : base;
    let contained = await resolveContainedPath(args.file, { roots, base: fileBase });
    if (!contained.ok) return `file: ${contained.reason}`;
  }
  return null;
}

/**
 * The complete check of one browser MCP request: allow-list first, then containment of its paths.
 * @param {{ serverName: unknown, method: unknown, params: any }} call
 * @param {{ stateGraph?: any, projectRoot: string }} context
 * @returns {Promise<string|null>}
 */
export async function browserMcpCallRefusal({ serverName, method, params }, context) {
  return browserToolRefusal(serverName, method, params)
    ?? (method === 'tools/call' ? await toolPathRefusal(params, context) : null);
}

/**
 * `browserMcpCallRefusal` for a tool call that the MCP endpoint routed to a child server.
 * @param {string} serverName
 * @param {string} toolName
 * @param {any} args
 * @param {string} projectRoot
 * @returns {Promise<string|null>}
 */
export function browserChildToolRefusal(serverName, toolName, args, projectRoot) {
  return browserMcpCallRefusal({
    serverName,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: args,
    },
  }, portalContainmentContext({ projectRoot }));
}

/** Meta tools a browser-origin MCP session may use; `call_tool` re-enters the routing with the same checks. */
export const BROWSER_META_TOOLS = new Set([
  'discover_tools',
  'call_tool',
]);

/**
 * The MCP tool result of a refused browser call.
 * @param {string} reason
 */
export function browserToolBlockedResult(reason) {
  console.error(`[mcp] browser tool call refused: ${reason}`);
  return { content: [{ type: 'text', text: `Refused: ${reason}` }], isError: true };
}

/** @param {string} pathname */
export function isMcpHttpPath(pathname) {
  return pathname === '/mcp' || pathname === '/mcp/message';
}

/**
 * The IDE (`/mcp-ws`) and remote-server (`/ws/client`) channels carry every tool; browser pages never open them.
 * @param {string|undefined} requestUrl
 */
export function isToolChannelUpgrade(requestUrl) {
  let pathname = new URL(requestUrl || '/', 'http://localhost').pathname;
  return pathname === '/mcp-ws' || pathname === '/ws/client';
}
