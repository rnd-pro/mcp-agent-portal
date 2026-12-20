import { postJson, RequestError } from './http.js';

/**
 * The failure text of an MCP answer, or null for a successful one: a tool result with `isError`
 * or a JSON-RPC error.
 * @param {any} data
 * @returns {string | null}
 */
function toolFailure(data) {
  if (data?.isError || data?.result?.isError) {
    return data.result?.content?.[0]?.text
      ?? data.content?.[0]?.text
      ?? (typeof data.error === 'string' ? data.error : data.error?.message)
      ?? 'Tool error';
  }
  if (data?.error) {
    return typeof data.error === 'string' ? data.error : data.error.message || 'Tool error';
  }
  return null;
}

/**
 * mcpCall — shared MCP tool invocation utility.
 *
 * Without options it waits as long as the server does (no client timeout). A failed answer rejects
 * with a `RequestError` carrying the HTTP status and the server's or tool's error text; a caller abort
 * rejects with `AbortError` (see `isAbortError` in http.js).
 * @param {string} serverName - MCP server name (e.g. 'agent-pool')
 * @param {string} toolName - Tool to call
 * @param {Object} [args={}] - Tool arguments
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<any>} Parsed result
 */
export async function mcpCall(serverName, toolName, args = {}, { signal, timeoutMs } = {}) {
  let data = await postJson('/api/mcp-call', {
    serverName,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: args,
    },
  }, {
    signal,
    timeoutMs,
  });
  return readMcpResult(data);
}

/**
 * Decode a tool response, including HTTP-successful MCP errors.
 * @param {any} data
 * @returns {any}
 */
export function readMcpResult(data) {
  let failure = toolFailure(data);
  if (failure !== null) throw new RequestError(failure, { status: 200, kind: 'tool' });
  let fallback = data?.result ?? data;
  let text = data?.result?.content?.[0]?.text
    ?? data?.content?.[0]?.text
    ?? data?.text
    ?? data?.response
    ?? JSON.stringify(fallback);
  try { return JSON.parse(text); }
  catch { return text; }
}

export default mcpCall;
