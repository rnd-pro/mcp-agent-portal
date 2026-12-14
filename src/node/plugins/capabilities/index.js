import { CAPABILITY_HUB_SERVER, createCapabilityHubServer } from '../../resource-policy/capability-hub.js';

/**
 * The capability door on the portal's MCP hub (on by default; `plugins.capabilities.enabled: false` turns it
 * off): agents list and invoke the capabilities their task was granted at intake
 * (resource-policy/capability-hub.js). No configuration of its own: the policy is `agentPortal.capabilities`.
 * @param {{ mcpProxy?: import('../../proxy/mcp-proxy.js').MCPProxyManager }} portalAPI
 * @param {object} _config
 * @param {ReturnType<typeof import('../plugin-services.js').createPluginScope>} scope
 */
export async function init(portalAPI, _config, scope) {
  let proxy = portalAPI.mcpProxy;
  if (!proxy?.registerServer) return;
  scope.effect(proxy.registerServer(CAPABILITY_HUB_SERVER, createCapabilityHubServer()));
}

export default {
  init,
};
