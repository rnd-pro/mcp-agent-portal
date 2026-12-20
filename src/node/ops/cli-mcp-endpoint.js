import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * Resolve the endpoint supplied to an agent by its owning Portal.
 * @param {string|undefined} value
 * @returns {URL|null}
 */
export function resolveCliMcpEndpoint(value) {
  if (!value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('PORTAL_MCP_URL must be a valid loopback MCP URL');
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.pathname !== '/mcp' || url.username || url.password || url.hash) {
    throw new Error('PORTAL_MCP_URL must be a loopback HTTP /mcp URL');
  }
  return url;
}

/**
 * Call the owning Portal with the agent's server-verifiable task identity.
 * @param {URL} endpoint
 * @param {string} toolName
 * @param {object} args
 * @param {{version: string, taskSecret?: string}} options
 */
export async function callCliMcpEndpoint(endpoint, toolName, args, options) {
  let headers = options.taskSecret ? { 'X-Agent-Portal-Task-Secret': options.taskSecret } : {};
  let transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers, redirect: 'error' },
  });
  let client = new Client({ name: 'mcp-agent-portal-cli', version: options.version });
  try {
    await client.connect(transport);
    return await client.callTool({ name: toolName, arguments: args }, undefined, { timeout: 30000 });
  } finally {
    try {
      if (transport.sessionId) await transport.terminateSession();
    } finally {
      await client.close();
    }
  }
}
