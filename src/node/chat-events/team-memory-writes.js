// Team Memory writes as events in the writing run's chat. Agents write Google Workspace files only through the
// Portal's in-process agent servers (google-workspace/agent-servers.js), which get the caller's verified route
// from the hub. A successful call of a tool that is not read-only and names a file whose id the Team Memory
// catalog lists is a Team Memory write. With the agent scope's revision guard the server reports the revisions
// before and after and whether the read-back confirmed the write; without it the event says only that the call
// succeeded. Claude Code reports no memory-write event of its own.
import { AGENT_ROUTE_META } from '../google-workspace/agent-servers.js';
import { fileIdsOf } from '../google-workspace/tool-arguments.js';
import { cloudTeamMemory } from '../team-memory/team-memory-agents.js';
import { appendTaskChatEvent, chatOfTask, stateGraphOf } from './task-chat.js';

/**
 * @typedef {object} AgentWrite
 * @property {string} tool the agent tool name (`google_docs_<tool>`)
 * @property {string} fileId
 * @property {{verified?: boolean, taskId?: string|null, role?: string|null}|null} route the caller's route
 * @property {{before?: string|null, after?: string|null, confirmed?: boolean}|null} guard
 * @property {number} at
 */

/**
 * An agent server that reports each successful call of a tool that is not read-only and names a file. The
 * read-only flags come from the server's own tool listing (the hub lists before it calls).
 * @param {{request: (method: string, params?: object) => Promise<object>}} server
 * @param {(write: AgentWrite) => unknown} onWrite called after the result is known; never delays it
 */
export function observeAgentWrites(server, onWrite) {
  /** @type {Map<string, boolean>} */
  let readOnly = new Map();

  async function listTools(params) {
    let result = await server.request('tools/list', params);
    for (let tool of result?.tools ?? []) readOnly.set(tool.name, tool.annotations?.readOnlyHint === true);
    return result;
  }

  async function isWriteTool(name) {
    if (!readOnly.has(name)) await listTools({}).catch(() => null);
    return readOnly.get(name) === false;
  }

  return {
    async request(method, params = {}) {
      if (method === 'tools/list') return listTools(params);
      let result = await server.request(method, params);
      let fileId = method === 'tools/call' && !result?.isError ? fileIdsOf(params.arguments)[0] : null;
      if (fileId && await isWriteTool(String(params.name))) {
        Promise.resolve()
          .then(() => onWrite({
            tool: String(params.name),
            fileId,
            route: params._meta?.[AGENT_ROUTE_META] ?? null,
            guard: result?.structuredContent?.writeGuard ?? null,
            at: Date.now(),
          }))
          .catch(error => console.warn(`[team-memory] a write was not recorded in the chat: ${error.message}`));
      }
      return result;
    },
  };
}

/**
 * @param {AgentWrite} write
 * @param {{path: string, chatId: string, taskId: string}} context
 * @returns {import('./chat-event.js').ChatEventInput}
 */
export function teamMemoryWriteEvent(write, { path, chatId, taskId }) {
  let guard = write.guard;
  let confirmed = guard ? guard.confirmed === true : null;
  return {
    key: `${taskId}|team-memory:${path}:${guard?.after ?? write.at}`,
    class: 'observed',
    kind: 'memory',
    type: 'team_memory_write',
    source: 'portal',
    taskId,
    agent: write.route?.role ?? null,
    ts: write.at,
    summary: confirmed === false ? `${path}: the write is not confirmed` : `Wrote ${path}`,
    status: confirmed === null ? 'done' : confirmed ? 'confirmed' : 'unconfirmed',
    details: {
      path,
      tool: write.tool,
      previousRevision: guard?.before ?? null,
      revision: guard?.after ?? null,
      confirmed,
    },
    links: {
      chatId,
    },
  };
}

/**
 * The Team Memory source path of a file, or null when the catalog does not list it.
 * @param {string} fileId
 * @param {Map<string, string>|null} catalog source paths to document ids
 */
export function teamMemoryPathOf(fileId, catalog) {
  for (let [path, id] of catalog ?? []) {
    if (id === fileId) return path;
  }
  return null;
}

/**
 * Record a write in the chat of the verified run that made it, when the file is a Team Memory document.
 * @param {AgentWrite} write
 * @param {object} options
 * @param {() => Promise<Map<string, string>|null>} options.catalog
 * @param {object|null} options.proxyManager
 * @param {object} [options.stateGraph]
 * @returns {Promise<object|null>} the stored event
 */
export async function recordTeamMemoryWrite(write, { catalog, proxyManager, stateGraph = null }) {
  let taskId = write.route?.verified ? write.route.taskId ?? null : null;
  if (!taskId) return null;
  let sg = await stateGraphOf(stateGraph ?? proxyManager?.stateGraph);
  let chatId = chatOfTask(proxyManager, sg, taskId);
  if (!chatId) return null;
  let path = teamMemoryPathOf(write.fileId, await catalog());
  if (!path) return null;
  return appendTaskChatEvent(proxyManager, sg, chatId, teamMemoryWriteEvent(write, {
    path,
    chatId,
    taskId,
  }));
}

/**
 * The recorder of the installation's agent servers: the catalog of its Team Memory in Google Workspace.
 * @param {object|null} proxyManager
 * @returns {(write: AgentWrite) => Promise<object|null>}
 */
export function teamMemoryWriteRecorder(proxyManager) {
  return write => recordTeamMemoryWrite(write, {
    proxyManager,
    catalog: async () => (await cloudTeamMemory()?.open().catalog()) ?? null,
  });
}
