import path from 'node:path';

import { createAgentServer } from '../../google-workspace/agent-servers.js';
import { observeAgentWrites, teamMemoryWriteRecorder } from '../../chat-events/team-memory-writes.js';
import { createAgentScope, normalizeAgentScope, trackerSpreadsheetIds } from '../../google-workspace/agent-scope.js';
import { createRouteAccessCheck } from '../../google-workspace/route-access.js';
import { PRODUCTS } from '../../google-workspace/permissions.js';
import { createWorkspaceService } from '../../google-workspace/workspace-service.js';
import { readConfig } from '../../config-store.js';
import { portalStateDir } from '../../ops/portal-paths.js';
import { createWorkspaceFileMetadataReader, createWorkspaceRevisionReader } from '../../team-memory/cloud-team-memory.js';

/** Name of the plugin service the task queue and the settings routes use. */
export const GOOGLE_WORKSPACE_SERVICE = 'googleWorkspace';

export const provides = [
  GOOGLE_WORKSPACE_SERVICE,
];

/**
 * The installation's Google Workspace integration: one Google identity (a user-imported OAuth client and its
 * sign-in, or a service account whose key is read from vault), and the official Workspace MCP servers for the
 * task queue (programmatic calls) and for agents (`google-<product>` servers on the portal's MCP hub). Config
 * (`plugins["google-workspace"]`, on by default): `auth` (`{ type: 'service-account', vault: { project, path,
 * command?, key? } }`; OAuth without it), `permissions` (`{ queue: { sheets: 'write' }, agents: { docs: 'read' } }`),
 * `endpoint` (`v1self` | `v1`), `approvals` (`{ sheets: { get_values: 'ALLOW_TOOL_ALWAYS' } }`, service account
 * only), `dailyLimit`, `agentScope` (per-route file scope of the agents' tools, off by default:
 * google-workspace/agent-scope.js).
 * @param {{ mcpProxy?: import('../../proxy/mcp-proxy.js').MCPProxyManager }} portalAPI
 * @param {{ auth?: { type?: string, vault?: import('../../ops/vault-file.js').VaultFileSource }, permissions?: object, endpoint?: 'v1' | 'v1self', approvals?: object, dailyLimit?: number, agentScope?: object }} config
 * @param {ReturnType<typeof import('../plugin-services.js').createPluginScope>} scope
 */
export async function init(portalAPI, config, scope) {
  let stateDir = portalStateDir();
  let service = createWorkspaceService({
    dir: path.join(stateDir, 'google-workspace'),
    auth: config.auth,
    permissions: config.permissions,
    endpoint: config.endpoint,
    approvals: config.approvals,
    dailyLimit: config.dailyLimit,
    onAlert: alert => portalAPI.mcpProxy?.pluginLoader?.dispatchAlert(alert),
  });
  try {
    if (service.account.importLegacy(path.join(stateDir, 'google'))) {
      console.error('[google-workspace] moved the tracker queue\'s Google sign-in into the secret store');
    }
  } catch (error) {
    console.error(`[google-workspace] could not take over the earlier Google sign-in: ${error.message}`);
  }

  let metadata = createWorkspaceFileMetadataReader(service);
  let parentsOf = async id => (await metadata(id, 'parents')).parents ?? [];
  let agentScope = createAgentScope({
    scope: normalizeAgentScope(config.agentScope, {
      trackerIds: trackerSpreadsheetIds(readConfig()),
    }),
    parentsOf,
    fileOf: id => metadata(id, 'parents,mimeType'),
    revisionOf: createWorkspaceRevisionReader(service),
  });
  let readBack = async (id) => {
    let value = await service.client('agents', 'drive').callTool('read_file_content', {
      fileId: id,
    });
    return typeof value === 'string' ? value : JSON.stringify(value);
  };

  /** @type {Array<() => void>} */
  let agentServers = [];
  function withdrawAgentServers() {
    for (let dispose of agentServers.splice(0)) dispose();
  }
  // Re-registering makes the hub list the tools again (after a sign-in or a permission change).
  function publishAgentServers() {
    withdrawAgentServers();
    let proxy = portalAPI.mcpProxy;
    if (!proxy?.registerServer) return;
    for (let product of PRODUCTS) {
      if (service.permissions.agents[product] === 'none') continue;
      try {
        agentServers.push(proxy.registerServer(`google-${product}`, observeAgentWrites(createAgentServer(service, product, {
          scope: agentScope,
          readBack,
        }), teamMemoryWriteRecorder(proxy))));
      } catch (error) {
        console.error(`[google-workspace] google-${product} is not available to agents: ${error.message}`);
      }
    }
  }
  scope.effect(withdrawAgentServers);
  publishAgentServers();

  if (service.account.method === 'service-account') {
    let active = true;
    scope.effect(() => {
      active = false;
    });
    // No sign-in step: connect now, so agents see the tools without waiting for the first queue poll.
    service.account.getAccessToken()
      .then(() => {
        console.error(`[google-workspace] connected as service account ${service.account.status().account}`);
        if (active) publishAgentServers();
      })
      .catch(error => console.error(`[google-workspace] the service account is not connected: ${error.message}`));
  }

  scope.provide(GOOGLE_WORKSPACE_SERVICE, Object.assign(service, {
    refreshAgentServers: publishAgentServers,
    agentScope,
    parentsOf,
    routeAccess: createRouteAccessCheck({
      service,
      scope: agentScope,
    }),
  }));
}

export default {
  provides,
  init,
};
