import { agentToolName } from './workspace-service.js';

/**
 * An in-process MCP server that shows agents one Workspace product through the portal's MCP hub: the official
 * server's tools the agents' permission allows, named `google_<product>_<tool>`, each call forwarded with this
 * installation's Google sign-in. Without a sign-in it lists no tools and a call answers with the reason.
 * @param {ReturnType<import('./workspace-service.js').createWorkspaceService>} service
 * @param {import('./permissions.js').WorkspaceProduct} product
 * @returns {{ request: (method: string, params?: object) => Promise<object> }}
 */
export function createAgentServer(service, product) {
  let client = service.client('agents', product);
  let prefix = agentToolName(product, '');

  /** @type {Record<string, (params: object) => Promise<object>>} */
  let methods = {
    async initialize() {
      return {
        protocolVersion: '2025-06-18',
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: `google-${product}`,
          version: '1',
        },
      };
    },
    async 'tools/list'() {
      if (!service.account.status().signedIn) {
        return {
          tools: [],
        };
      }
      let tools = await client.listTools().catch(() => []);
      return {
        tools: tools.map(tool => ({
          ...tool,
          name: agentToolName(product, tool.name),
        })),
      };
    },
    async 'tools/call'(params) {
      let name = String(params?.name ?? '');
      if (!name.startsWith(prefix)) throw new Error(`Unknown tool ${name}.`);
      try {
        return await client.callToolRaw(name.slice(prefix.length), params.arguments ?? {});
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: error.message,
            },
          ],
        };
      }
    },
  };

  return {
    async request(method, params = {}) {
      let handler = methods[method];
      if (!handler) throw new Error(`Method ${method} is not supported.`);
      return handler(params);
    },
  };
}
