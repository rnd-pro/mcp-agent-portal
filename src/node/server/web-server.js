// @ctx web-server.ctx
import { portalCycleEnabled } from '../ops/isolation.js';
import http from 'node:http';
import { pipeline } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerService } from './local-gateway.js';
import { MCPProxyManager } from '../proxy/mcp-proxy.js';
import { createRoutes, dispatch } from './api-routes.js';
import { createProjectRoutes } from './api-routes-projects.js';
import { projectTabsFor } from '../project-tabs.js';
import { getStateGraph as getPortalStateGraph } from '../state-graph.js';
import { createRuntimeRoutes } from './api-routes-runtime.js';
import { createConversationArchiver, createPortalWorkspaceLifecycle, startWorkspaceReconciler } from '../workspace-lifecycle/runtime.js';
import { normalizeLifecycleSettings } from '../workspace-lifecycle/settings.js';
import { discoverOpenCodeModels } from '../adapters/index.js';
import { createMcpHttpHandler } from '../proxy/mcp-http-handler.js';
import { withProposalActions } from '../improvement-proposals/proposal-tool.js';
import { META_TOOLS, resumeChatTool } from '../proxy/mcp-multiplexer.js';
import { handlePortalGoalTool, isPortalGoalTool } from '../proxy/portal-goal-tools.js';
import {
  handlePortalOrchestratorTool,
  isPortalOrchestratorTool,
} from '../proxy/portal-orchestrator-tools.js';
import { resolveChatCreationAgent } from '../proxy/chat-delegate-routing.js';
import {
  callableTools,
  filterPublicMcpTools,
  hubToolRefusal,
  internalMcpToolBlockedResult,
  isInternalMcpToolName,
  isPublicMcpToolServer,
  refusedToolResult,
  splitMcpHealthStatus,
} from '../proxy/mcp-tool-visibility.js';
import { callerResultsFolder, storedToolResult, withoutOutputSchemas } from '../proxy/stored-tool-results.js';
import { toolCatalogOf } from '../proxy/tool-catalog.js';
import { recordCreatedChat } from '../orchestration/chat-access.js';
import {
  buildDevelopmentMap,
  compactDevelopmentMap,
  parseTaskStateResult,
} from '../proxy/orchestration-development-map.js';
import { createAnthropicGatewayHandler } from './anthropic-gateway.js';
import { createNetworkAccessStatus, getNetworkAccessConfig, resolveRequestedPort } from './network-access.js';
import { createNetworkAuthController } from './network-auth.js';
import { guardToolCall, journalChatRunGate, journalOrLog, withCallerAudit } from './caller-audit.js';
import { guardChatLimits, requestedChatLimits } from './chat-limit-guard.js';
import { CALLER_ACTIONS, childToolAction, guardedToolNamed } from './caller-actions.js';
import { createPortalMux } from '../proxy/portal-mux.js';
import { runtimeSnapshot } from '../runtime-snapshot/index.js';
import { workspaceView } from '../workspace-view.js';
import { hostFeed } from '../host-feed.js';
import { processFeed } from '../process-feed.js';
import { closeManagedPlaywrightBrowsers } from '../browser/managed-playwright.js';
import { createManagedPlaywrightMcp } from './managed-playwright-mcp.js';
import {
  enableEmbeddedShutdown,
  shutdownPool,
} from '../../../packages/agent-pool-mcp/src/runner/process-manager.js';
import { createChatRunRoute } from './routes/chat-run.js';
import { runHandler } from './routes/http.js';
import { createServerDemoMode } from './demo-mode.js';
import { createRequestGuard } from './request-origin.js';
import { AGENT_ROUTE_META } from '../google-workspace/agent-servers.js';
import { callerRoute } from '../google-workspace/agent-scope.js';
import { chatDelegationRefusal } from '../proxy/chat-delegation-limits.js';
import { serveInterfaceThemeFile } from './routes/interface-theme-routes.js';
import { isDemoRefusedPath } from './demo-refusals.js';
import {
  BROWSER_META_TOOLS,
  browserChildToolRefusal,
  browserToolBlockedResult,
  isMcpHttpPath,
  isToolChannelUpgrade,
} from './browser-tool-policy.js';

let __dirname = path.dirname(fileURLToPath(import.meta.url));
let ROOT_DIR = path.join(__dirname, '..', '..', '..');
let WEB_DIR = path.join(ROOT_DIR, 'web');
let DIST_WEB_DIR = path.join(ROOT_DIR, 'dist', 'web');
let PACKAGES_DIR = path.join(ROOT_DIR, 'packages');
let NODE_MODULE_PACKAGE_NAMES = new Set(['symbiote-ui', 'symbiote-engine']);
const INTERNAL_TASK_STATE_TIMEOUT_MS = 5_000;
let defaultManagedPlaywrightMcp = createManagedPlaywrightMcp();

function managedPlaywrightMcpOf(proxyManager) {
  return proxyManager?.managedPlaywrightMcp || defaultManagedPlaywrightMcp;
}

/**
 * The URL of a request, or null for a target that is none, such as `//`.
 * @param {import('node:http').IncomingMessage} req
 * @returns {URL|null}
 */
function requestUrl(req) {
  try {
    return new URL(req.url || '/', 'http://localhost');
  } catch {
    return null;
  }
}

/**
 * Answer an upgrade with an HTTP error. The client may be gone already, and the socket has no other error listener.
 * @param {import('node:stream').Duplex} socket
 * @param {string} status
 */
function refuseUpgrade(socket, status) {
  socket.on('error', () => socket.destroy());
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function jsonTextResult(value, extra = {}) {
  return {
    ...extra,
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

async function readInternalTaskState(proxyManager) {
  if (!proxyManager?.requestFromChild) return { tasks: [], staleProcesses: [] };
  try {
    let result = await proxyManager.requestFromChild('agent-pool', 'tools/call', {
      name: 'list_tasks',
      arguments: {},
    }, INTERNAL_TASK_STATE_TIMEOUT_MS);
    return parseTaskStateResult(result);
  } catch (error) {
    return { tasks: [], staleProcesses: [], error: error.message };
  }
}

function summarizeStaleProcesses(staleProcesses = []) {
  let items = Array.isArray(staleProcesses) ? staleProcesses : [];
  return {
    count: items.length,
    taskIds: items.map((item) => item?.taskId).filter(Boolean).slice(0, 20),
  };
}

/** @type {Record<string, string>} */
let MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Text assets that the build precompresses to .br/.gz siblings.
const PRECOMPRESSED_EXTENSIONS = new Set(['.js', '.css']);

/**
 * Content-hashed bundle assets (e.g. `app-WB6X7TQR.js`) are immutable: their URL
 * changes whenever their bytes change, so they can be cached forever.
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isImmutableAsset(targetPath) {
  return /-[0-9A-Z]{8}\.(?:js|css)$/.test(path.basename(targetPath));
}

/**
 * Pick the best precompressed variant the client accepts, if one was emitted at
 * build time. Returns null when the asset is not precompressible or no sibling
 * exists (e.g. vendor files served from node_modules).
 * @param {string} targetPath
 * @param {string} [acceptEncoding]
 * @returns {{ encoding: string, path: string } | null}
 */
export function negotiatePrecompressedVariant(targetPath, acceptEncoding = '') {
  if (!PRECOMPRESSED_EXTENSIONS.has(path.extname(targetPath))) return null;
  let accept = String(acceptEncoding);
  if (/\bbr\b/.test(accept) && fs.existsSync(`${targetPath}.br`)) {
    return { encoding: 'br', path: `${targetPath}.br` };
  }
  if (/\bgzip\b/.test(accept) && fs.existsSync(`${targetPath}.gz`)) {
    return { encoding: 'gzip', path: `${targetPath}.gz` };
  }
  return null;
}

export function createStaticFileHeaders(targetPath) {
  let ext = path.extname(targetPath);
  let mime = MIME_TYPES[ext] || 'application/octet-stream';
  let headers = {
    'Content-Type': mime,
    'Cache-Control': isImmutableAsset(targetPath)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache, no-store, must-revalidate',
  };
  if (PRECOMPRESSED_EXTENSIONS.has(ext)) {
    headers.Vary = 'Accept-Encoding';
  }
  return headers;
}

export function resolveWebRoot(options = {}) {
  let env = options.env || process.env;
  let webDir = options.webDir || WEB_DIR;
  let distWebDir = options.distWebDir || DIST_WEB_DIR;
  if (env.AGENT_PORTAL_WEB_ROOT) {
    return path.resolve(String(env.AGENT_PORTAL_WEB_ROOT));
  }
  if (options.dev || env.AGENT_PORTAL_DEV_WEB === '1' || process.argv.includes('--dev')) {
    return webDir;
  }
  let distIndexPath = path.join(distWebDir, 'index.html');
  return fs.existsSync(distIndexPath) ? distWebDir : webDir;
}

export function resolveStaticFileTarget(reqPath, options = {}) {
  let rootDir = options.rootDir || ROOT_DIR;
  let webRoot = options.webRoot || WEB_DIR;
  let packagesDir = options.packagesDir || PACKAGES_DIR;
  let normalizedPath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  // Route /packages/<name>/... to packages/<name>/...
  let pkgMatch = normalizedPath.match(/^[/\\]?packages[/\\]([^/\\]+)[/\\]?(.*)/);
  // Route reviewed browser vendor modules from node_modules.
  let vendorMatch = normalizedPath.match(/^[/\\]?vendor[/\\]([^/\\]+)[/\\]?(.*)/);
  // Route shared DOM-free helpers used by both Node and browser code.
  let isoMatch = normalizedPath.match(/^[/\\]?src[/\\]iso[/\\]?(.*)/);

  if (pkgMatch) {
    let pkgName = pkgMatch[1];
    let restPath = pkgMatch[2] || 'index.js';
    return NODE_MODULE_PACKAGE_NAMES.has(pkgName)
      ? path.join(rootDir, 'node_modules', pkgName, restPath)
      : path.join(packagesDir, pkgName, restPath);
  }
  if (vendorMatch) {
    let vendorName = vendorMatch[1];
    let restPath = vendorMatch[2] || 'index.js';
    if (vendorName === 'symbiote') {
      return path.join(rootDir, 'node_modules', '@symbiotejs', 'symbiote', restPath);
    }
    if (vendorName === 'robla') {
      return path.join(rootDir, 'node_modules', 'robla', restPath);
    }
    return null;
  }
  if (isoMatch) {
    let restPath = isoMatch[1] || '';
    return path.join(rootDir, 'src', 'iso', restPath);
  }
  return path.join(webRoot, normalizedPath === '/' ? 'index.html' : normalizedPath);
}

/**
 * Serve a static file from WEB_DIR, packages/, reviewed vendors, or shared iso helpers.
 * @param {string} reqPath
 * @param {string} method
 * @param {http.ServerResponse} res
 */
function serveStaticFile(reqPath, method, res, options = {}) {
  let targetPath = resolveStaticFileTarget(reqPath, options);
  if (!targetPath) {
    res.writeHead(403);
    res.end('Forbidden vendor');
    return;
  }

  if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
    targetPath = path.join(targetPath, 'index.html');
  }

  if (!fs.existsSync(targetPath)) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  let headers = createStaticFileHeaders(targetPath);
  if (options.cycle && targetPath === path.join(options.webRoot, 'index.html')) {
    let html = fs.readFileSync(targetPath, 'utf8').replace(/<head(\s[^>]*)?>/i, '$&<meta name="portal-cycle" content="1">');
    res.writeHead(200, { ...headers, 'Cache-Control': 'no-store' });
    res.end(method === 'HEAD' ? undefined : html);
    return;
  }
  let variant = negotiatePrecompressedVariant(targetPath, options.acceptEncoding);
  if (variant) {
    headers['Content-Encoding'] = variant.encoding;
    let content = fs.readFileSync(variant.path);
    res.writeHead(200, headers);
    res.end(method === 'HEAD' ? undefined : content);
    return;
  }

  let content = fs.readFileSync(targetPath);
  res.writeHead(200, headers);
  res.end(method === 'HEAD' ? undefined : content);
}

/**
 * Proxy an API request to a backend MCP server (fallback for unknown /api/ routes).
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {MCPProxyManager} proxyManager
 */
function proxyToBackend(req, res, url, proxyManager) {
  // Read routes only, and only to a server of this portal that declares its port: a backend's own write
  // endpoints, and backends that other portal instances started for other checkouts, are not reachable.
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET, HEAD' });
    res.end(JSON.stringify({ error: 'Only read requests are forwarded to backend servers' }));
    return;
  }
  let serverName = url.searchParams.get('server') || 'project-graph';
  let serverDef = proxyManager.servers.get(serverName);
  let backendPort = serverDef ? serverDef.port : null;

  if (backendPort) {
    let options = {
      hostname: '127.0.0.1',
      port: backendPort,
      path: url.pathname + url.search,
      method: req.method,
      headers: { ...req.headers, host: `localhost:${backendPort}` },
    };
    let proxyReq = http.request(options, (proxyRes) => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      // An answer that breaks off is cut off for the client too.
      pipeline(proxyRes, res, () => {});
    });
    proxyReq.on('error', () => {
      if (res.headersSent) return;
      res.writeHead(502);
      res.end(JSON.stringify({ error: 'Backend unavailable' }));
    });
    req.pipe(proxyReq);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Unknown API endpoint or server not found' }));
}

function trackHttpShutdown(server, onListenError) {
  let sockets = new Set();
  let phase = 'starting';
  let stopping = false;
  let closeStarted = false;
  let finishShutdown;

  function destroySockets() {
    for (let socket of sockets) socket.destroy();
  }

  function requestClose() {
    if (closeStarted || phase === 'closed' || phase === 'failed') return;
    closeStarted = true;
    try {
      server.close(error => {
        if (error) destroySockets();
        finishShutdown?.(error);
      });
    } catch (error) {
      destroySockets();
      finishShutdown?.(error);
    }
  }

  function removeStartupListeners() {
    server.off('listening', onListening);
    server.off('error', onError);
  }

  function onListening() {
    phase = 'listening';
    removeStartupListeners();
    if (stopping) requestClose();
  }

  function failListen(error) {
    phase = 'failed';
    removeStartupListeners();
    server.off('connection', onConnection);
    if (stopping) finishShutdown?.(error);
  }

  function onError(error) {
    failListen(error);
    if (!stopping) onListenError(error);
  }

  function onConnection(socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (stopping) socket.destroy();
  }

  function onClose() {
    phase = 'closed';
    removeStartupListeners();
    server.off('connection', onConnection);
    finishShutdown?.();
  }

  server.on('connection', onConnection);
  server.once('listening', onListening);
  server.once('error', onError);
  server.once('close', onClose);

  function closeHttpServer() {
    stopping = true;
    if (phase === 'closed' || phase === 'failed') return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer = setTimeout(() => {
        finishShutdown(new Error('HTTP shutdown timed out; remaining sockets were terminated.'));
        destroySockets();
      }, 10_000);
      finishShutdown = (error) => {
        clearTimeout(timer);
        finishShutdown = null;
        if (error) reject(error);
        else resolve();
      };
      if (phase === 'listening') requestClose();
    });
  }

  return { close: () => closeHttpServer(), failListen };
}

/**
 * Start the web server with HTTP API + static file serving.
 * @param {string} projectRoot
 * @param {object} [options]
 * @param {ReturnType<typeof import('../runtime-continuity/desktop-trial.js').beginDesktopTrial>}
 *   [options.desktopTrial]
 * @param {(code: number) => Promise<void>} [options.onShutdownRequested]
 * @returns {{server: http.Server, proxyManager: MCPProxyManager, networkAccess: object,
 *   startBackgroundServices: () => void, shutdown: () => Promise<void>}}
 */
export function startWebServer(projectRoot, {
  desktopTrial = null,
  onShutdownRequested = null,
  managedPlaywrightMcp = null,
} = {}) {
  let webRoot = resolveWebRoot();
  let networkAccess = getNetworkAccessConfig();
  let requestedPort = resolveRequestedPort();
  if (desktopTrial && requestedPort !== desktopTrial.port) {
    throw new Error('Desktop handover requires the recorded listening port.');
  }
  enableEmbeddedShutdown();
  let networkAccessStatus = { ...networkAccess, localUrl: null, lanUrls: [] };
  let networkAuth = createNetworkAuthController();
  let serverDemoMode = createServerDemoMode({ projectRoot });
  let requestGuard = createRequestGuard({ publicHost: serverDemoMode.enabled });
  let proxyManager = new MCPProxyManager(projectRoot, { deferStartupEffects: Boolean(desktopTrial) });
  let activePlaywrightMcp = managedPlaywrightMcp || createManagedPlaywrightMcp();
  proxyManager.managedPlaywrightMcp = activePlaywrightMcp;
  toolCatalogOf(proxyManager).watch();
  proxyManager.connectedTools = () => _connectedTools(proxyManager);
  proxyManager.setToolCallRouter((toolName, args, options) => _routeToolCall(proxyManager, toolName, args, { ...options, projectRoot }));
  proxyManager.initStateSync();
  if (!desktopTrial) projectTabsFor(getPortalStateGraph()).watchChildCards();
  let routes = createRoutes({
    proxyManager,
    projectRoot,
    networkAuth,
    getNetworkAccessStatus: () => networkAccessStatus,
    getServerAddress: () => server.address(),
  });
  routes = { ...routes, ...networkAuth.routes() };
  let cycle = portalCycleEnabled() && !serverDemoMode.enabled;
  let { identityFor } = networkAuth;
  let mux = cycle && createPortalMux({
    graph: getPortalStateGraph(),
    proxy: proxyManager,
    identityFor,
    sources: { workspace: workspaceView, host: hostFeed, process: processFeed },
  });
  if (cycle) {
    routes['POST /api/chats/run'] = createChatRunRoute(proxyManager, identityFor);
  }
  let projectRoutes = createProjectRoutes({ proxyManager, identityFor });
  let runtimeRoutes = createRuntimeRoutes({
    proxyManager,
    projectRoot,
    stateGraph: getPortalStateGraph,
  });
  let allRoutes = { ...routes, ...projectRoutes, ...runtimeRoutes };
  if (serverDemoMode.enabled) {
    allRoutes = { ...allRoutes, ...serverDemoMode.routes };
  }
  allRoutes = withCallerAudit(allRoutes, CALLER_ACTIONS, getPortalStateGraph);
  let anthropicGatewayHandler = createAnthropicGatewayHandler();

  // ── MCP HTTP Gateway ──────────────────────────────────
  // Spawned sub-agents connect here instead of launching isolated stdio MCP.
  // All tool calls are routed through the same proxyManager as the stdio multiplexer.
  let mcpHttpHandler = null;
  // Deferred init: tools aren't available until servers start (~3s)
  function getMcpHandler() {
    if (mcpHttpHandler) return mcpHttpHandler;
    // Lazy-create with live tools from proxy manager
    mcpHttpHandler = createMcpHttpHandler({
      getTools: context => _callerTools(proxyManager, context),
      onToolCall: async (name, args, options) => {
        return _routeToolCall(proxyManager, name, args, { ...options, projectRoot });
      },
      onResourcesList: async () => {
        return _aggregateResources(proxyManager);
      },
      corsHeaders: (req) => requestGuard.corsHeaders(req),
    });
    return mcpHttpHandler;
  }

  let handleRequest = (req, res) => {
    let url = requestUrl(req);
    if (!url) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request target' }));
      return;
    }

    if (networkAccess.lanEnabled && networkAccess.networkAuthRequired !== false
      && !networkAuth.requireNetworkAuthorization(req, res)) {
      return;
    }

    let hostRefusal = requestGuard.hostRefusal(req);
    if (hostRefusal) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: hostRefusal }));
      return;
    }

    if (desktopTrial?.held && (req.method !== 'GET' ||
      !['/api/health', '/api/runtime/continuity'].includes(url.pathname))) {
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta http-equiv="refresh" content="2"><title>Agent Portal</title>' +
          '<p>Waiting for desktop handover.</p>');
        return;
      }
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Desktop handover is awaiting commit.' }));
      return;
    }

    // CORS preflight: only trusted origins (the portal's own pages, loopback tools, the desktop shell).
    if (req.method === 'OPTIONS') {
      let cors = requestGuard.corsHeaders(req);
      if (!cors) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-Api-Key, Anthropic-Version, Mcp-Session-Id, X-Agent-Portal-Task-Secret',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id',
      });
      res.end();
      return;
    }

    if (requestGuard.changesState(req.method)) {
      // The MCP endpoint keeps serving loopback tools (an MCP inspector); its browser tool calls are limited to
      // the browser allow-list. Every other route accepts browser writes from the portal's own page only.
      let refusal = isMcpHttpPath(url.pathname) ? requestGuard.crossSiteRefusal(req) : requestGuard.ownPageRefusal(req);
      if (refusal) {
        console.error(`[http] refused ${req.method} ${url.pathname} from ${req.headers.origin ?? 'no origin'}: ${refusal}`);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: refusal }));
        return;
      }
    }

    if (serverDemoMode.enabled && isDemoRefusedPath(url.pathname, isMcpHttpPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unavailable in public demo mode' }));
      return;
    }

    // MCP Streamable HTTP endpoint
    if (isMcpHttpPath(url.pathname)) {
      getMcpHandler()(req, res);
      return;
    }

    if (url.pathname.startsWith('/interface-themes/')) {
      serveInterfaceThemeFile(req, res, url.pathname);
      return;
    }

    // Anthropic-compatible LLM gateway for Claude Code:
    // set ANTHROPIC_BASE_URL=http://<portal>/anthropic
    if (url.pathname.startsWith('/anthropic/')) {
      return anthropicGatewayHandler(req, res);
    }

    if (['/api/chats/run', '/api/chats/command'].includes(url.pathname)
      && (!cycle || !identityFor(req))) {
      journalChatRunGate(getPortalStateGraph(), req);
      res.writeHead(403);
      res.end();
      return;
    }
    if (cycle && ['/api/state', '/api/state/commit'].includes(url.pathname)) {
      res.writeHead(403);
      res.end();
      return;
    }

    // Route map dispatch — one-liner routing (CIT pattern)
    if (dispatch(allRoutes, req, res)) return;

    // Fallback: proxy unknown /api/ to backend MCP servers
    if (url.pathname.startsWith('/api/')) {
      if (serverDemoMode.enabled) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown public demo API endpoint' }));
        return;
      }
      proxyToBackend(req, res, url, proxyManager);
      return;
    }

    // Static files
    serveStaticFile(url.pathname, req.method, res, {
      webRoot,
      acceptEncoding: req.headers['accept-encoding'],
      cycle: cycle && Boolean(identityFor(req)),
    });
  };
  let server = http.createServer((req, res) => {
    runHandler(handleRequest, req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    if (desktopTrial?.held) {
      socket.destroy();
      return;
    }
    let url = requestUrl(req);
    if (!url) {
      refuseUpgrade(socket, '400 Bad Request');
      return;
    }
    // Browsers do not apply CORS to WebSockets, so another page could otherwise drive chats and agents. The
    // IDE and remote-server channels carry every tool and are never opened by a browser page.
    let upgradeRefusal = requestGuard.hostRefusal(req) || requestGuard.ownPageRefusal(req)
      || (req.headers.origin !== undefined && isToolChannelUpgrade(req.url) ? 'tool channel is not open to browser pages' : null);
    if (upgradeRefusal) {
      console.error(`[http] refused WebSocket ${url.pathname} from ${req.headers.origin ?? 'no origin'}: ${upgradeRefusal}`);
      refuseUpgrade(socket, '403 Forbidden');
      return;
    }
    if (networkAccess.lanEnabled && networkAccess.networkAuthRequired !== false
      && !networkAuth.hasAuthorizedUpgrade(req)) {
      socket.destroy();
      return;
    }
    let { pathname } = url;
    if (pathname === '/portal/mux') {
      if (mux) mux.upgrade(req, socket, head);
      else socket.destroy();
      return;
    }
    if (cycle && /^\/+ws\/+(state|chat)(\/|$)/.test(pathname)) {
      socket.destroy();
      return;
    }
    if (serverDemoMode.enabled) {
      if (!serverDemoMode.handleUpgrade(req, socket, head)) socket.destroy();
      return;
    }
    if (proxyManager.handleUpgrade(req, socket, head)) {
      return;
    }
    socket.destroy();
  });

  function stopRuntimeSnapshot() {
    process.off('exit', stopRuntimeSnapshot);
    try {
      runtimeSnapshot.stop();
    } catch (error) {
      // The rest of the shutdown goes on.
      console.error(`[portal] The runtime snapshot did not stop: ${error.message}`);
    }
  }

  let stopWorkspaceReconciler = () => {};
  let disposeGateway = null;
  let servicesStarted = false;
  function startBackgroundServices() {
    try {
      initializeBackgroundServices();
    } catch (error) {
      void cleanup().catch(cleanupError => console.error('[portal] Startup cleanup failed:', cleanupError));
      throw error;
    }
  }

  function initializeBackgroundServices() {
    if (cleanupPromise || servicesStarted || desktopTrial?.held || !server.listening) return;
    servicesStarted = true;
    let port = server.address().port;
    if (desktopTrial) projectTabsFor(getPortalStateGraph()).watchChildCards();
    proxyManager.portalMcpUrl = `http://127.0.0.1:${port}/mcp`;
    let projectName = path.basename(projectRoot);
    Object.assign(networkAccessStatus, createNetworkAccessStatus(port, networkAccess));
    if (process.env.PORTAL_LOCAL_GATEWAY !== 'off') {
      let registration = registerService('portal', port, {
        embedded: true,
        projectName,
        projectPath: projectRoot,
        host: networkAccessStatus.bindHost,
      });
      disposeGateway = registration.cleanup;
      process.once('exit', releaseGatewayOnExit);
    }
    stopWorkspaceReconciler = startWorkspaceReconciler(
      createPortalWorkspaceLifecycle(),
      () => normalizeLifecycleSettings(getPortalStateGraph().getSettings().workspaceLifecycle),
      getPortalStateGraph(),
      { archiveConversations: createConversationArchiver(getPortalStateGraph()) },
    );
    // Fire-and-forget: populate OpenCode model cache
    discoverOpenCodeModels().catch(() => {});
    runtimeSnapshot.start();
    server.once('close', stopRuntimeSnapshot);
    process.once('exit', stopRuntimeSnapshot);
  }
  let muxClosed = false;
  function closeMux() {
    if (!mux || muxClosed) return;
    muxClosed = true;
    mux.close();
  }

  function releaseGateway() {
    process.off('exit', releaseGatewayOnExit);
    let dispose = disposeGateway;
    disposeGateway = null;
    return dispose?.();
  }

  function releaseGatewayOnExit() {
    try {
      releaseGateway();
    } catch (error) {
      console.error('[portal] Gateway exit cleanup failed:', error);
    }
  }

  let httpLifecycle = trackHttpShutdown(server, error => {
    console.error('[portal] HTTP startup failed:', error);
    void exitAfterCleanup(1);
  });

  let cleanupPromise = null;
  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = Promise.resolve().then(async () => {
      let failures = [];
      let settle = async (operation) => {
        try {
          return await operation();
        } catch (error) {
          failures.push(error);
          return null;
        }
      };
      let httpClosing = settle(httpLifecycle.close);
      await settle(stopWorkspaceReconciler);
      await settle(closeMux);
      let [, browserFailures] = await Promise.all([
        settle(releaseGateway),
        (async () => {
          let mcpFailures = await settle(() => activePlaywrightMcp.closeAll());
          let managedFailures = await settle(closeManagedPlaywrightBrowsers);
          return [
            ...(mcpFailures || []),
            ...(managedFailures || []),
          ];
        })(),
        settle(() => shutdownPool('Portal shutdown')),
      ]);
      if (browserFailures.length) failures.push(...browserFailures);
      await settle(() => proxyManager.stopAll());
      await httpClosing;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      if (failures.length) throw new AggregateError(failures, 'Portal shutdown cleanup failed.');
    });
    return cleanupPromise;
  }

  let exitPromise = null;
  let requestedExitCode = 0;
  function exitAfterCleanup(exitCode) {
    if (onShutdownRequested) return onShutdownRequested(exitCode);
    requestedExitCode = Math.max(requestedExitCode, exitCode);
    if (exitPromise) return exitPromise;
    exitPromise = cleanup().then(
      () => process.exit(requestedExitCode),
      error => {
        console.error('[portal] Shutdown cleanup failed:', error);
        process.exit(1);
      },
    );
    return exitPromise;
  }

  function onSignal() {
    return exitAfterCleanup(0);
  }

  server.once('close', () => {
    cleanup().catch(error => console.error('[portal] Server cleanup failed:', error));
  });
  if (!onShutdownRequested) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }

  function startServices() {
    try {
      startBackgroundServices();
    } catch (error) {
      console.error('[portal] Background service startup failed:', error);
      void exitAfterCleanup(1);
    }
  }
  try {
    server.listen(requestedPort, networkAccess.bindHost, startServices);
  } catch (error) {
    httpLifecycle.failListen(error);
    if (onShutdownRequested) {
      console.error('[portal] HTTP startup failed:', error);
      queueMicrotask(() => exitAfterCleanup(1));
    } else {
      void cleanup().catch(cleanupError => console.error('[portal] Startup cleanup failed:', cleanupError));
      throw error;
    }
  }

  return {
    server,
    proxyManager,
    networkAccess: networkAccessStatus,
    startBackgroundServices,
    shutdown: cleanup,
  };
}

export default startWebServer;

// ═══════════════════════════════════════════════════════
//  MCP HTTP Gateway helpers
// ═══════════════════════════════════════════════════════

/**
 * Collect all tools from all child MCP servers.
 * Returns a flat array of MCP tool definitions.
 * @param {MCPProxyManager} proxyManager
 * @returns {Promise<Array<object>>}
 */
async function _collectAllTools(proxyManager) {
  let catalog = toolCatalogOf(proxyManager);
  await catalog.refresh({ onlyOld: true });
  return [...withProposalActions(META_TOOLS), ...catalog.entries().map(({ tool }) => tool)];
}

function _resultsFolder(proxyManager, context) {
  return callerResultsFolder(context, proxyManager.workflowBoardService?.resultsFolderOf);
}

export async function _callerTools(proxyManager, context) {
  let playwrightMcp = managedPlaywrightMcpOf(proxyManager);
  let playwrightTools = context === undefined
    ? playwrightMcp.toolDefinitions()
    : playwrightMcp.visibleTools(context);
  let tools = callableTools([
    ...await _collectAllTools(proxyManager),
    ...playwrightTools,
  ], context);
  return _resultsFolder(proxyManager, context) ? withoutOutputSchemas(tools) : tools;
}

/**
 * Route a tool call to the correct child MCP server. Large and binary parts of its result become files of the calling
 * run's card.
 * @param {MCPProxyManager} proxyManager
 * @param {string} toolName
 * @param {object} args
 * @param {{ context?: { verifiedSlug?: string } }} [options] - Server-verified
 *   transport identity (e.g. MCP per-task secret resolution). Threaded only to
 *   the in-process portal tools; child MCP servers receive args alone.
 * @returns {Promise<object>}
 */
export async function _routeToolCall(proxyManager, toolName, args, options = {}) {
  let result = await _toolResult(proxyManager, toolName, args, options);
  return storedToolResult(result, toolName, _resultsFolder(proxyManager, options.context));
}

async function _toolResult(proxyManager, toolName, args, options) {
  let refusal = hubToolRefusal(toolName, options.context);
  if (refusal) return refusedToolResult(refusal);
  let playwrightMcp = managedPlaywrightMcpOf(proxyManager);
  if (playwrightMcp.isToolName(toolName)) {
    return playwrightMcp.callTool(toolName, args, options);
  }
  if (META_TOOLS.some(t => t.name === toolName)) {
    if (options.browserOrigin && !BROWSER_META_TOOLS.has(toolName)) return browserToolBlockedResult(`tool ${toolName} is not available to the browser`);
    return _routePortalToolCall(proxyManager, toolName, args, options);
  }

  if (isInternalMcpToolName(toolName)) {
    let guarded = guardedToolNamed(toolName);
    if (guarded) {
      journalOrLog(getPortalStateGraph(), {
        caller: options.context?.caller ?? { type: 'unidentified', name: 'unidentified', taskId: null, runId: null },
        action: guarded.action,
        target: guarded.target,
        result: 'refused',
        reason: 'internal_tool',
      });
    }
    return internalMcpToolBlockedResult(toolName);
  }

  // Find which server owns this tool; on a cache miss refresh once and look again.
  let catalog = toolCatalogOf(proxyManager);
  let ownerOf = () => catalog.entries().find(({ tool }) => tool.name === toolName)?.server;
  let serverName = ownerOf();
  if (!serverName) {
    await catalog.refresh();
    serverName = ownerOf();
  }
  if (serverName) {
    if (options.browserOrigin) {
      let refusal = await browserChildToolRefusal(serverName, toolName, args, options.projectRoot);
      if (refusal) return browserToolBlockedResult(refusal);
    }
    let guarded = childToolAction(serverName, toolName);
    let childCall = async () => proxyManager.requestFromChild(serverName, 'tools/call', {
      name: toolName,
      arguments: args,
      ...await _callerMeta(proxyManager, serverName, options),
    }, 600_000); // 10 min timeout for long-running tools
    if (!guarded) return childCall();
    let verdict = await guardToolCall({
      stateGraph: getPortalStateGraph(),
      caller: options.context?.caller ?? { type: 'unidentified', name: 'unidentified', taskId: null, runId: null },
      action: guarded.action,
      target: guarded.target,
    }, childCall);
    if (verdict.refusal) return browserToolBlockedResult(verdict.refusal);
    return verdict.result;
  }

  return { content: [{ type: 'text', text: `Unknown tool: ${toolName}` }], isError: true };
}

// An in-process server of the Portal (the Google tools) learns the calling agent's route from the hub, never
// from the agent's arguments; child processes and remote servers never see it.
async function _callerMeta(proxyManager, serverName, options) {
  if (!proxyManager.servers?.get(serverName)?.inProcess) return {};
  let { getStateGraph } = await import('../state-graph.js');
  return {
    _meta: {
      [AGENT_ROUTE_META]: callerRoute(options.context, getStateGraph()),
    },
  };
}

async function _routePortalToolCall(proxyManager, toolName, args = {}, options = {}) {
  if (toolName === 'discover_tools') {
    let children = [
      ...await _collectChildTools(proxyManager),
      ...managedPlaywrightMcpOf(proxyManager).discoverEntries(options.context, options),
    ];
    let callable = new Set(callableTools(children.map(item => item.tool), options.context));
    let tools = children.filter(item => callable.has(item.tool));
    let query = (args.query || '').toLowerCase();
    let serverFilter = (args.server || '').toLowerCase();
    let results = [];
    for (let { tool, server } of tools) {
      let text = `${tool.name} ${tool.description || ''}`.toLowerCase();
      if (query && !text.includes(query)) continue;
      if (serverFilter && !server.toLowerCase().includes(serverFilter)) continue;
      results.push({ name: tool.name, description: tool.description || '', server });
    }
    return { content: [{ type: 'text', text: JSON.stringify({ tools: results, total: tools.length }, null, 2) }] };
  }

  if (toolName === 'call_tool') {
    let realToolName = args.name;
    if (!realToolName) {
      return { content: [{ type: 'text', text: 'Missing "name" argument — specify which tool to call' }], isError: true };
    }
    return _routeToolCall(proxyManager, realToolName, args.arguments || {}, options);
  }

  if (toolName === 'get_portal_status') {
    let tools = await _collectChildTools(proxyManager);
    let servers = [...proxyManager.servers.keys()].filter(isPublicMcpToolServer);
    let { publicHealth, internalHealth } = splitMcpHealthStatus(proxyManager.getHealthStatus());
    let sg = proxyManager.stateGraph;
    if (!sg) {
      let { getStateGraph } = await import('../state-graph.js');
      sg = getStateGraph();
    }
    let taskState = await readInternalTaskState(proxyManager);
    let developmentMap = buildDevelopmentMap({ sg, taskState });
    return jsonTextResult({
      servers: servers.map(name => ({ name })),
      health: publicHealth,
      internalHealth,
      totalTools: tools.length,
      mode: process.env.PORTAL_MODE || 'standalone',
      systemLoad: developmentMap.system,
      developmentMap: args?.detail === 'full' ? developmentMap : compactDevelopmentMap(developmentMap),
      staleProcesses: summarizeStaleProcesses(taskState.staleProcesses),
    });
  }

  if (toolName === 'create_chat') {
    let { getStateGraph } = await import('../state-graph.js');
    let sg = getStateGraph();
    let projectId = args.projectId || null;
    if (!projectId && args.parentChatId) {
      let parentMeta = sg.get(`chats/${args.parentChatId}`);
      if (parentMeta) projectId = parentMeta.projectId || null;
    }
    let limitRefusal = chatDelegationRefusal(sg, {
      parentChatId: args.parentChatId || null,
      chatId: null,
      projectId,
    });
    if (limitRefusal) return jsonTextResult({ ok: false, error: limitRefusal.message, refusal: limitRefusal }, { isError: true });
    let chatLimit = guardChatLimits({
      sg,
      caller: options.context?.caller,
      projectId,
      requested: requestedChatLimits(args),
    });
    if (chatLimit) return jsonTextResult({ ok: false, error: chatLimit.error, refusal: chatLimit.refusal }, { isError: true });
    let resourceGroup = args.resource_group || null;
    let chat = sg.createChat({
      name: args.name,
      adapter: args.adapter || 'pool',
      agent: resolveChatCreationAgent(args),
      provider: resourceGroup && resourceGroup !== 'none' ? null : (args.provider || null),
      model: resourceGroup && resourceGroup !== 'none' ? null : (args.model || null),
      approval_mode: args.approval_mode || null,
      resource_group: resourceGroup,
      chatType: args.chatType || null,
      parentChatId: args.parentChatId || null,
      projectId,
      agentIcon: args.agentIcon || null,
      agentColor: args.agentColor || null,
    }, 'mcp');
    recordCreatedChat(sg, chat.id, options.context);
    proxyManager.broadcastMonitor({ jsonrpc: '2.0', method: 'patch', params: { path: 'chats.created', value: chat } });
    let fullChat = sg.getChat(chat.id) || { id: chat.id };
    return jsonTextResult({
      ok: true,
      chatId: chat.id,
      chat: fullChat,
      developmentMap: buildDevelopmentMap({ sg, chatId: chat.id }),
    });
  }

  if (toolName === 'send_chat_message') {
    let { getStateGraph } = await import('../state-graph.js');
    let sg = getStateGraph();
    sg.appendChatMessage(args.chatId, {
      role: args.role || 'agent',
      text: args.text,
    });
    let chat = sg.getChat(args.chatId) || { id: args.chatId };
    proxyManager.broadcastMonitor({ jsonrpc: '2.0', method: 'patch', params: { path: 'chats.updated', value: args.chatId } });
    return jsonTextResult({
      ok: true,
      chatId: args.chatId,
      messageCount: Array.isArray(chat.messages) ? chat.messages.length : chat.messageCount || null,
      chat,
      developmentMap: buildDevelopmentMap({ sg, chatId: args.chatId }),
    });
  }

  if (toolName === 'resume_chat') {
    return resumeChatTool(proxyManager, args, options.context);
  }

  if (isPortalOrchestratorTool(toolName)) {
    return handlePortalOrchestratorTool(proxyManager, toolName, args, 'mcp-http', options);
  }

  if (isPortalGoalTool(toolName)) {
    return handlePortalGoalTool(proxyManager, toolName, args, 'mcp-http');
  }

  if (toolName === 'remember') {
    let { remember } = await import('../memory-store.js');
    return { content: [{ type: 'text', text: remember(args.key, args.value) }] };
  }

  if (toolName === 'recall') {
    let { recall } = await import('../memory-store.js');
    return { content: [{ type: 'text', text: JSON.stringify(recall(args.query), null, 2) }] };
  }

  return { content: [{ type: 'text', text: `Unknown portal tool: ${toolName}` }], isError: true };
}

async function _collectChildTools(proxyManager) {
  let catalog = toolCatalogOf(proxyManager);
  await catalog.refresh();
  return catalog.entries();
}

// The catalog a run's tool record is derived from. A start waits for it, so it never waits for a slow server.
async function _connectedTools(proxyManager) {
  let { tools, failed } = await toolCatalogOf(proxyManager).snapshot();
  return {
    tools: filterPublicMcpTools([
      ...withProposalActions(META_TOOLS),
      ...managedPlaywrightMcpOf(proxyManager).toolDefinitions(),
      ...tools,
    ]),
    failed,
  };
}

/**
 * Aggregate resources from all child MCP servers.
 * @param {MCPProxyManager} proxyManager
 * @returns {Promise<{ resources: Array<object> }>}
 */
async function _aggregateResources(proxyManager) {
  let allResources = [];
  for (let serverName of proxyManager.servers.keys()) {
    try {
      let result = await proxyManager.requestFromChild(serverName, 'resources/list', {});
      if (result?.resources) allResources.push(...result.resources);
    } catch { /* skip */ }
  }
  return { resources: allResources };
}
