// The Portal web server in this test process, with its own state and settings folder. No child MCP server starts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * @param {Record<string, object>} [mcpServers] installed servers in the settings file
 */
export async function startIsolatedWebServer(mcpServers = {}) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-server-'));
  let projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  Object.assign(process.env, {
    PORTAL_STATE_DIR: root,
    PORTAL_CONFIG_PATH: path.join(root, 'agent-portal.json'),
    PORTAL_LOCAL_GATEWAY_DIR: path.join(root, 'gateway'),
  });
  let { updateConfig } = await import('../../../src/node/config-store.js');
  updateConfig((config) => {
    config.mcpServers = { ...config.mcpServers, ...mcpServers };
  });
  let { startWebServer } = await import('../../../src/node/server/web-server.js');
  let { getStateGraph } = await import('../../../src/node/state-graph.js');
  let { server, proxyManager } = startWebServer(projectRoot);
  // The state graph writes its snapshot once more when the process exits, and this handler runs after that one.
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  let { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    server,
    proxyManager,
    async stop() {
      proxyManager.stopAll();
      let closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await getStateGraph().flushChatWrites();
    },
  };
}
