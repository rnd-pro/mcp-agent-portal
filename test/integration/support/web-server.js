// The Portal web server in this test process, on the test preload's isolated home. No child MCP server starts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * @param {Record<string, object>} [mcpServers] installed servers in the settings file
 */
export async function startIsolatedWebServer(mcpServers = {}) {
  let projectRoot = fs.mkdtempSync(path.join(os.homedir(), 'project-'));
  let { updateConfig } = await import('../../../src/node/config-store.js');
  updateConfig((config) => {
    config.mcpServers = { ...config.mcpServers, ...mcpServers };
  });
  let { startWebServer } = await import('../../../src/node/server/web-server.js');
  let { getStateGraph } = await import('../../../src/node/state-graph.js');
  let { server, proxyManager } = startWebServer(projectRoot);
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  let { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    proxyManager,
    async stop() {
      proxyManager.stopAll();
      let closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
      let graph = getStateGraph();
      await graph.flushChatWrites();
      graph.flush();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    },
  };
}
