/**
 * Shared MCP proxy helpers.
 */

/**
 * @param {object} mcpProxy
 * @param {string} taskId
 * @param {{structured?: boolean}} [options]
 * @returns {Promise<any>}
 */
export async function fetchTaskResult(mcpProxy, taskId, { structured = false } = {}) {
  return mcpProxy.requestFromChild('agent-pool', 'tools/call', {
    name: 'get_task_result',
    arguments: { task_id: taskId, ...(structured ? { format: 'portal-session/v1' } : {}) },
  });
}

export default { fetchTaskResult };
