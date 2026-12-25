// @ctx ws-client.ctx
import WebSocket from 'ws';
import { MCPMultiplexer } from '../proxy/mcp-multiplexer.js';
import { parsedMessage, reportSocketProblems } from '../proxy/socket-problems.js';

/**
 * Starts a WebSocket client to connect to a Master node.
 * This effectively makes the current node a "Remote MCP Server" from the perspective of the master.
 * 
 * @param {string} url - The WebSocket URL of the master node
 * @param {import('../proxy/mcp-proxy.js').MCPProxyManager} proxyManager 
 */
export function startWSClient(url, proxyManager) {
  let ws = new WebSocket(url);
  let report = reportSocketProblems(ws, '🔴 [WSClient] master');
  let multiplexer = new MCPMultiplexer(proxyManager);
  
  // Replace stdio writing with WebSocket sending
  multiplexer.sendToIde = (msg) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  ws.on('open', () => {
    console.error(`✅ [WSClient] Connected to master at ${url}`);
    
    // Start listening to child servers if not already started
    // If the proxy is already running, this will just wire up the callback
    proxyManager.startAllServers((serverName, msg) => {
      multiplexer.handleChildMessage(serverName, msg);
    });
  });

  ws.on('message', (data) => {
    let msg = parsedMessage(data);
    if (!msg) {
      report('ignored a message that is not a JSON object');
      return;
    }
    try {
      multiplexer.handleIdeMessage(msg);
    } catch (err) {
      report(`could not handle a message (${err?.name})`);
    }
  });

  ws.on('close', () => {
    console.error('🟡 [WSClient] Disconnected from master. Reconnecting in 5s...');
    setTimeout(() => startWSClient(url, proxyManager), 5000);
  });
}
