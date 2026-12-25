// @ctx mcp-proxy.ctx
import { browserOps, browserSnapshot, browserWritable } from './browser-state.js';
import { journalOrLog, localOwnerPage } from '../server/caller-audit.js';
import { resolveRequestCaller, TASK_SECRET_HEADER } from '../server/agent-identity-resolver.js';
import { callerRefusal } from '../server/principal.js';
import { touchesLimitState } from '../server/state-write-guard.js';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterPool } from '../adapters/pool.js';
import { PluginLoader } from '../plugins/plugin-loader.js';
import { getStateGraph } from '../state-graph.js';
import { assertGraphCallPath } from '../project-graph/project-scoped-args.js';
import { readScanSettings } from '../workspace-lifecycle/settings.js';
import { startTrackerRows } from '../improvement-proposals/tracker-rows-service.js';
import { getWorkflowBoardService } from '../workflow-board-service.js';
import { logTrajectory } from '../mlops/flywheel.js';
import { findInRegistry } from '../server/marketplace-registry.js';
import { getSkillsRoot, getTeamMemoryRoot } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';
import { ChatWsServer } from './chat-ws-server.js';
import { isTerminalTaskNotificationType, TaskRouter } from './task-router.js';
import { MCPMultiplexer } from './mcp-multiplexer.js';
import { describeServerRuntime, resolveServerLaunch } from './bundled-servers.js';
import { resolveRequestedPort, withoutRequestedPort } from '../server/network-access.js';
import { portalConfigPath, portalStatePath } from '../ops/portal-paths.js';
import { updateConfig } from '../config-store.js';
import { ServerProcessRegistry, stopOrphanedServers } from './server-process-registry.js';
import { attachBoardChatProjection } from '../chat-events/board-projection.js';

let pkgJson;
try {
  let pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../package.json');
  pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
} catch (e) {
  console.error('Failed to load package.json for version:', e);
  pkgJson = { version: 'unknown' };
}
const SERVER_VERSION = `${pkgJson.version}+${Date.now()}`;

const CONFIG_PATH = portalConfigPath();
const SERVER_PROCESSES_DIR = portalStatePath(['mcp-servers']);

const MAX_CRASHES = 10;

/**
 * The error of a request to a server that has no process: which server, and why.
 * @param {string} serverName
 * @param {object|undefined} settings
 */
function serverNotRunning(serverName, settings) {
  let why = !settings
    ? 'it is not installed in this Portal'
    : settings.isRemote ? 'its client disconnected'
      : settings.spawnError ? `it could not start: ${settings.spawnError}`
        : settings.startedOnce ? 'it stopped and did not start again' : 'this Portal has not started it';
  return Object.assign(new Error(`Server not running: "${serverName}" (${why}).`), {
    code: 'server_not_running',
    server: serverName,
  });
}

/**
 * @param {import('ws').RawData} data
 * @returns {Record<string, any>|null} null for anything but a JSON object
 */
function parsedMessage(data) {
  try {
    let msg = JSON.parse(data.toString());
    return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
  } catch {
    return null;
  }
}

const DISABLED_MCP_SERVERS = new Set(['context-x']);
const MCP_CLIENT_SUMMARY_LIMIT = 12;

function boundedTelemetryText(value, max = 80) {
  if (typeof value !== 'string') return null;
  let text = value.replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e]/g, '').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Inactivity Watchdog
 * @param {() => void} onTimeout 
 * @param {number} inactivityMs 
 * @returns {{kick: Function, stop: Function}}
 */
function createWatchdog(onTimeout, inactivityMs = 30000) {
  let timer = null;
  let watchdog = {
    kick() {
      clearTimeout(timer);
      timer = setTimeout(onTimeout, inactivityMs);
    },
    stop() {
      clearTimeout(timer);
      timer = null;
    },
  };
  watchdog.kick();
  return watchdog;
}

/**
 * Whether a request still progresses: a failed progress check counts as no progress.
 * @param {(() => Promise<boolean>|boolean)|undefined} keepAlive
 * @returns {Promise<boolean>}
 */
async function progressing(keepAlive) {
  if (!keepAlive) return false;
  try {
    return Boolean(await keepAlive());
  } catch {
    return false;
  }
}

/** Manages spawning, lifecycle, and communication with child MCP servers. */
export class MCPProxyManager {
  /** @type {(() => void)|null} */
  #stopTrackerRows = null;
  /** @type {Set<import('ws').WebSocket>} */
  #stateClients = new Set();
  #stateEpoch = randomUUID();

  #statePatch(v, ops) {
    return {
      jsonrpc: '2.0',
      method: 'patch',
      params: { v, base: v - 1, epoch: this.#stateEpoch, ops: browserOps(v, ops), serverVersion: SERVER_VERSION },
    };
  }
  #initializedServers = new Set();
  #healthInterval = null;
  #healthFailures = new Map();
  #reconcileTickRetry = null;

  constructor(projectRoot = process.cwd(), { deferStartupEffects = false } = {}) {
    this.projectRoot = projectRoot;
    /** @type {Map<string, object>} */
    this.servers = new Map();
    /** @type {Map<string, object>} */
    this.inactiveServers = new Map();
    /** @type {Set<import('ws').WebSocket>} */
    this.monitors = new Set();
    /** @type {Set<Function>} */
    this.multiplexerCallbacks = new Set();
    /** @type {Map<object, object>} */
    this.mcpClients = new Map();
    this.nextMcpClientId = 1;
    this.nextRequestId = 1;
    /** @type {Map<string, { resolve: Function, reject: Function, watchdog?: object }>} */
    this.pendingRequests = new Map();
    this.adapterPool = new AdapterPool({});
    this.pluginLoader = new PluginLoader({}, { adapterPool: this.adapterPool, mcpProxy: this, broadcast: (msg) => this.broadcastMonitor(msg) });
    /** @type {Function|null} Called when servers are added/removed */
    this.onServerChange = null;
    /** @type {((name: string) => void)|null} Called when a server can answer requests */
    this.onServerConnected = null;
    
    this.chatWsServer = new ChatWsServer(this);
    this.taskRouter = new TaskRouter(this);

    this.deferredStartup = deferStartupEffects;
    this.pendingCoreServers = [];
    if (!deferStartupEffects) this.#stopOrphanedServers();
    this.serverProcesses = new ServerProcessRegistry(SERVER_PROCESSES_DIR);

    this.loadConfig();
  }

  #stopOrphanedServers() {
    for (let orphan of stopOrphanedServers(SERVER_PROCESSES_DIR)) {
      console.error(`[mcp-proxy] stopped ${orphan.name} (pid ${orphan.pid}) left by an exited backend`);
    }
  }

  trackMcpClient(ws) {
    let now = Date.now();
    let client = {
      id: `mcp-${this.nextMcpClientId++}`,
      transport: 'mcp-ws',
      connectedAt: now,
      lastActivityAt: now,
      initialized: false,
      clientName: null,
      lastMethod: null,
      rootCount: 0,
    };
    this.mcpClients.set(ws, client);
    return client;
  }

  touchMcpClient(ws, method = null) {
    let client = this.mcpClients.get(ws);
    if (!client) return null;
    client.lastActivityAt = Date.now();
    let safeMethod = boundedTelemetryText(method, 80);
    if (safeMethod) client.lastMethod = safeMethod;
    return client;
  }

  markMcpClientInitialized(ws, msg = {}) {
    let client = this.touchMcpClient(ws, 'initialize');
    if (!client) return null;
    let params = msg.params || {};
    client.initialized = true;
    client.clientName = boundedTelemetryText(params.clientInfo?.name || params.clientInfo?.title, 80);
    let roots = params.roots || params.capabilities?.roots;
    client.rootCount = Array.isArray(roots) ? roots.length : 0;
    return client;
  }

  untrackMcpClient(ws) {
    this.mcpClients.delete(ws);
  }

  getMcpClientSummary(now = Date.now()) {
    let clients = [...this.mcpClients.values()]
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    return {
      schemaVersion: 1,
      total: clients.length,
      initialized: clients.filter(client => client.initialized).length,
      quiet: clients.filter(client => now - (client.lastActivityAt || 0) > 120000).length,
      lastActivityAt: clients[0]?.lastActivityAt || null,
      transports: {
        mcpWs: clients.filter(client => client.transport === 'mcp-ws').length,
      },
      clients: clients.slice(0, MCP_CLIENT_SUMMARY_LIMIT).map(client => ({
        id: client.id,
        transport: client.transport,
        initialized: client.initialized,
        clientName: client.clientName,
        lastMethod: client.lastMethod,
        rootCount: client.rootCount,
        connectedAt: client.connectedAt,
        lastActivityAt: client.lastActivityAt,
      })),
    };
  }

  loadConfig() {
    this.inactiveServers.clear();
    try {
      if (fs.existsSync(CONFIG_PATH)) {
        let config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        if (config.mcpServers) {
          for (let [name, settings] of Object.entries(config.mcpServers)) {
            if (DISABLED_MCP_SERVERS.has(name)) {
              this.inactiveServers.set(name, {
                ...settings,
                inactiveReason: 'disabled',
              });
              continue;
            }
            let color = `hsl(${Math.floor(Math.random() * 360)}, 65%, 55%)`;
            this.servers.set(name, {
              ...settings,
              color,
              agents: 0,
              pid: null,
              process: null,
              crashes: 0,
              respawnTimer: null,
            });
          }
        }
        if (config.adapters) {
          this.adapterPool = new AdapterPool(config.adapters);
        }
        this.pluginLoader = new PluginLoader({
          ...config,
          plugins: {
            'google-workspace': {},
            capabilities: {},
            ...config.plugins,
          },
        }, {
          adapterPool: this.adapterPool,
          mcpProxy: this,
          broadcast: (msg) => this.broadcastMonitor(msg)
        });
      }
    } catch (err) {
      console.error('Failed to load MCP config:', err);
    }

    // Validate loaded entries
    for (let [name, settings] of this.servers) {
      if (!settings.command) {
        console.error(`[config] Server "${name}" missing "command" field; skipping`);
        this.servers.delete(name);
        continue;
      }
      if (!Array.isArray(settings.args)) {
        settings.args = [];
      }
    }

    // Auto-install core servers if missing
    const CORE_SERVERS = ['project-graph', 'agent-pool'];
    let installedCore = [];
    for (let coreName of CORE_SERVERS) {
      if (!this.servers.has(coreName)) {
        let def = findInRegistry(coreName);
        if (def) {
          this.servers.set(coreName, {
            command: def.command,
            args: def.args,
            color: `hsl(${Math.floor(Math.random() * 360)}, 65%, 55%)`,
            agents: 0,
            pid: null,
            process: null,
            crashes: 0,
            respawnTimer: null,
          });
          installedCore.push(coreName);
        }
      }
    }
    
    if (installedCore.length) {
      if (this.deferredStartup) this.pendingCoreServers = installedCore;
      else this.#persistConfig(installedCore);
    }
  }

  /**
   * Validate a config object without loading it.
   * @param {object} config
   * @returns {string[]} array of error messages (empty = valid)
   */
  static validateConfig(config) {
    let errors = [];
    if (!config.mcpServers || typeof config.mcpServers !== 'object') {
      errors.push('Missing "mcpServers" object');
      return errors;
    }
    for (let [name, s] of Object.entries(config.mcpServers)) {
      if (!s.command) errors.push(`"${name}": missing "command"`);
      if (s.args && !Array.isArray(s.args)) errors.push(`"${name}": "args" must be array`);
    }
    return errors;
  }

  // AU09: bring up the workflow reconcile tick, resiliently. A single throw here (e.g. a transient
  // state-graph read at boot) previously left the periodic tick unstarted for the whole process
  // lifetime — the board never reconciled or recovered again. This is idempotent (reconcileTick.start()
  // no-ops when already active) and self-healing: it is also called from the task-event edge trigger, so
  // the first tool event after a failed boot re-attempts the start, and a bounded timer retries meanwhile.
  ensureWorkflowReconcileTick() {
    if (this.workflowBoardService?.reconcileTick?.active) return;
    try {
      if (!this.workflowBoardService) this.workflowBoardService = getWorkflowBoardService(this);
      this.workflowBoardService.reconcileTick.start();
      this.#stopTrackerRows ??= startTrackerRows({
        service: this.workflowBoardService,
        stateGraph: getStateGraph(),
        onAlert: alert => this.pluginLoader?.dispatchAlert(alert),
      });
      if (this.#reconcileTickRetry) { clearTimeout(this.#reconcileTickRetry); this.#reconcileTickRetry = null; }
    } catch (err) {
      console.error('[MCPProxy] workflow reconcile tick start error (will retry):', err);
      if (!this.#reconcileTickRetry) {
        this.#reconcileTickRetry = setTimeout(() => {
          this.#reconcileTickRetry = null;
          this.ensureWorkflowReconcileTick();
        }, 30_000);
        if (typeof this.#reconcileTickRetry.unref === 'function') this.#reconcileTickRetry.unref();
      }
    }
  }

  resumeStartupEffects() {
    if (!this.deferredStartup) return;
    this.#stopOrphanedServers();
    if (this.pendingCoreServers.length) this.#persistConfig(this.pendingCoreServers);
    this.pendingCoreServers = [];
    this.deferredStartup = false;
  }

  startAllServers() {
    this.resumeStartupEffects();
    for (let serverName of this.servers.keys()) {
      this.spawnServer(serverName);
    }
    this.pluginLoader.initAll().catch(err => console.error('[MCPProxy] Plugin init error:', err));
    this.startHealthCheck();
    this.ensureWorkflowReconcileTick();

    // Set up persistent roots/list handler for all child servers
    this.#installRootsHandler();

    // Track which servers have been initialized
    this.#initializedServers = new Set();
  }

  #buildWorkspaceRoots() {
    let sg = getStateGraph();
    let projects = sg.getProjectHistory();
    let roots = [];
    let seen = new Set();

    let addRoot = (rootPath, name) => {
      if (!rootPath || rootPath === '/') return;
      let resolved = path.resolve(rootPath);
      if (seen.has(resolved)) return;
      seen.add(resolved);
      roots.push({ uri: `file://${resolved}`, name: name || path.basename(resolved) || 'portal' });
    };

    // The child project-graph uses the first root as its workspace boundary.
    // For per-project backends, that must be the backend project root, not the
    // most recently opened project from the global dashboard history.
    addRoot(this.projectRoot, path.basename(this.projectRoot) || 'portal');

    for (let p of projects) {
      addRoot(p.path, p.prefix || p.name || (p.path ? path.basename(p.path) : null));
    }

    return roots.length > 0 ? roots : [{ uri: `file://${this.projectRoot}`, name: 'portal' }];
  }

  /**
   * Send initialize with roots from StateGraph to child server(s).
   * This is only needed in web-only mode where no IDE sends initialize.
   * @param {string} [serverName] - If provided, initialize only this server. Otherwise all.
   */
  #sendSyntheticInitialize(serverName) {
    let roots = this.#buildWorkspaceRoots();

    let initMsg = {
      jsonrpc: '2.0',
      id: this.nextRequestId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: 'mcp-agent-portal', version: '2.0.0' },
        roots,
      },
    };

    let initId = initMsg.id;
    let targetServers = serverName ? [serverName] : [...this.servers.keys()];

    let answers = [];
    for (let sName of targetServers) {
      let s = this.servers.get(sName);
      if (s && s.process) {
        answers.push(new Promise((settle) => {
          // Register a pending request so the initialize response doesn't error
          this.pendingRequests.set(`${sName}:${initId}`, {
            resolve: () => {
              // After initialize response, send initialized notification
              this.sendToChild(sName, {
                jsonrpc: '2.0',
                method: 'notifications/initialized',
              });
              this.onServerConnected?.(sName);
              settle(true);
            },
            reject: () => settle(false),
          });
          this.sendToChild(sName, initMsg);

          // Set up timeout to clean up pending request
          setTimeout(() => {
            this.pendingRequests.delete(`${sName}:${initId}`);
            settle(false);
          }, 5000);
        }));
      }
    }
    return Promise.all(answers);
  }

  /**
   * Start a server this Portal started before and that is down now (it exited, gave up after repeated
   * crashes, or waits for its next respawn), and wait for its initialize answer. A server stopped on purpose
   * (stopServer) stays down. A caller's retry (the Resource Groups board, a chat) brings it back instead of
   * failing until the Portal restarts. One start at a time per server.
   * @param {string} serverName
   * @returns {Promise<void>}
   */
  #startAgain(serverName) {
    let settings = this.servers.get(serverName);
    if (settings.startingAgain) return settings.startingAgain;
    if (settings.respawnTimer) clearTimeout(settings.respawnTimer);
    settings.respawnTimer = null;
    settings.crashes = 0;
    console.error(`[mcp-proxy] ${serverName}: down at a request; starting it again`);
    settings.startingAgain = (async () => {
      this.#initializedServers?.add(serverName);
      this.spawnServer(serverName);
      await this.#sendSyntheticInitialize(serverName);
    })().finally(() => {
      settings.startingAgain = null;
    });
    return settings.startingAgain;
  }

  /**
   * Install a persistent handler that responds to roots/list requests from child servers.
   * This is kept alive for the lifetime of the proxy (not just init).
   */
  #installRootsHandler() {
    let rootsHandler = (sName, msg) => {
      if (msg.method === 'roots/list' && msg.id !== undefined) {
        let roots = this.#buildWorkspaceRoots();
        this.sendToChild(sName, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { roots },
        });
      }
    };
    this.multiplexerCallbacks.add(rootsHandler);
  }

  spawnServer(serverName) {
    let settings = this.servers.get(serverName);
    if (settings.process) return;

    settings.agents = 1; // At least 1 agent (the IDE itself)
    this.broadcastMonitor({
      jsonrpc: '2.0',
      method: 'patch',
      params: { path: 'project.agents', value: settings.agents },
    });

    let env = { ...process.env, ...settings.env };
    let teamMemoryRoot = getTeamMemoryRoot();
    let skillsRoot = getSkillsRoot();
    if (teamMemoryRoot && !env.AGENT_PORTAL_MEMORY_ROOT) env.AGENT_PORTAL_MEMORY_ROOT = teamMemoryRoot;
    if (skillsRoot && !env.AGENT_PORTAL_SKILLS_ROOT) env.AGENT_PORTAL_SKILLS_ROOT = skillsRoot;
    // Agent runs reach this backend's MCP hub, not another portal's port file (a fixed port is known before
    // the server listens).
    let port = resolveRequestedPort(env);
    if (this.portalMcpUrl) env.PORTAL_MCP_URL = this.portalMcpUrl;
    else if (port && !env.PORTAL_MCP_URL) env.PORTAL_MCP_URL = `http://127.0.0.1:${port}/mcp`;
    // PORTAL_BACKEND=1 is the single-writer ownership trigger: ONLY the long-lived backend process may
    // enforce ownership of the shared ~/.agent-portal state (see getStateGraph). It must NOT leak into
    // child MCP servers (e.g. the agent-pool) or their descendants (worker `claude -p` agents) — a
    // descendant that touches getStateGraph() would otherwise claim the token and make the real backend
    // hit `ownership-lost` and exit(0), causing a restart-churn storm that flaps portal.local.
    delete env.PORTAL_BACKEND;
    env = withoutRequestedPort(env);
    let launch = resolveServerLaunch(serverName, settings, env);
    settings.launchInfo = describeServerRuntime(serverName, launch);
    let { source, version, revision, command } = settings.launchInfo;
    console.error(`[mcp-proxy] ${serverName}: ${source} ${source === 'bundled' ? `${version} at ${revision || 'unknown revision'}` : command}`);
    let child = spawn(launch.command, launch.args, {
      cwd: settings.cwd || this.projectRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    settings.startedOnce = true;
    settings.stopped = false;
    settings.spawnError = null;
    settings.process = child;
    settings.pid = child.pid;
    this.serverProcesses.add(serverName, child.pid);

    // Send synthetic initialize shortly after spawning
    setTimeout(() => {
      if (!this.#initializedServers?.has(serverName)) {
        this.#initializedServers?.add(serverName);
        this.#sendSyntheticInitialize(serverName);
      }
    }, 500);

    // Stderr line buffer: data arrives in arbitrary chunks that may split lines
    let stderrBuffer = '';

    child.stderr.on('data', (data) => {
      // Kick all watchdogs for this server
      for (let [key, req] of this.pendingRequests) {
        if (key.startsWith(`${serverName}:`) && req.watchdog) {
          req.watchdog.kick();
        }
      }

      stderrBuffer += data.toString();
      let lines = stderrBuffer.split('\n');
      // Keep the last (potentially incomplete) line in the buffer
      stderrBuffer = lines.pop();

      // Parse task notifications from stderr side-channel
      for (let line of lines) {
        if (line.startsWith('__TASK_NOTIFY__')) {
          try {
            let msg = JSON.parse(line.slice('__TASK_NOTIFY__'.length));
            // Agent Pool settles on stderr. Its payload must stay off the MCP multiplexers.
            if (serverName === 'agent-pool' && msg.method === 'notifications/task/event') {
              this.#routeTaskEvent(msg, isTerminalTaskNotificationType(msg.params?.type));
            }
          } catch (err) {
            console.error(`[${serverName}] Failed to parse __TASK_NOTIFY__:`, err.message);
          }
          continue;
        }
        let stderrLine = line.trim();
        if (stderrLine) {
          settings.lastStderr = stderrLine;
        }
      }
    });

    child.on('error', (err) => {
      console.error(`[${serverName}] Spawn error:`, err);
      // A child that never started (no pid: a missing command or working directory) emits no exit. Clear it, so
      // requests fail at once with the cause and a retry starts it again, instead of waiting for a timeout.
      if (child.pid === undefined && settings.process === child) {
        settings.process = null;
        settings.pid = null;
        settings.spawnError = err.message;
        this.#rejectPending(serverName, serverNotRunning(serverName, settings));
      }
    });

    // A child that crashes/exits on startup closes its stdin read end, so any in-flight write to it
    // (e.g. the synthetic-initialize handshake fired ~500ms after spawn) surfaces as an EPIPE 'error'
    // event on the stdin stream. Without a listener Node re-throws it as an unhandled exception and
    // takes the manager down. Swallow it here — the exit handler owns lifecycle/respawn.
    child.stdin.on('error', (err) => {
      if (err?.code !== 'EPIPE') console.error(`[${serverName}] stdin error:`, err);
    });

    child.on('exit', (code, signal) => {
      settings.process = null;
      settings.pid = null;
      this.serverProcesses.remove(child.pid);

      // P1: Immediately reject all pending requests for this server
      this.#rejectPending(serverName, new Error(`Server "${serverName}" crashed`));

      // Intentional shutdown (SIGTERM from stop/restart) — don't respawn
      if (signal === 'SIGTERM' || code === 0) {
        return;
      }

      // Crash — respawn with exponential backoff
      settings.crashes = (settings.crashes || 0) + 1;
      let delay = Math.min(1000 * Math.pow(2, settings.crashes - 1), 30000);
      console.error(`[${serverName}] crashed (code=${code}). Respawning in ${delay}ms (attempt ${settings.crashes})`);

      this.broadcastMonitor({
        jsonrpc: '2.0',
        method: 'event',
        params: { 
          type: 'crash', 
          tool: serverName, 
          ts: Date.now(),
          success: false,
          args: { code, attempt: settings.crashes, delay } 
        },
      });

      this.pluginLoader.dispatchAlert({
        type: 'crash',
        server: serverName,
        message: `Server "${serverName}" crashed (code=${code}). Respawning in ${delay}ms (attempt ${settings.crashes}).`,
        code,
        attempt: settings.crashes,
      });

      // P3: Stop respawning after MAX_CRASHES consecutive failures
      if (settings.crashes >= MAX_CRASHES) {
        console.error(`[${serverName}] Exceeded ${MAX_CRASHES} consecutive crashes; restart manually.`);
        return;
      }

      settings.respawnTimer = setTimeout(() => {
        this.spawnServer(serverName);
        // P2: Reset crash counter after 60s stable uptime (was 10s)
        setTimeout(() => {
          if (settings.process) settings.crashes = 0;
        }, 60000);
      }, delay);
    });

    let outBuffer = '';
    child.stdout.on('data', (data) => {
      // Kick all watchdogs for this server
      for (let [key, req] of this.pendingRequests) {
        if (key.startsWith(`${serverName}:`) && req.watchdog) {
          req.watchdog.kick();
        }
      }

      outBuffer += data.toString();

      let nlIndex;
      while ((nlIndex = outBuffer.indexOf('\n')) !== -1) {
        let line = outBuffer.slice(0, nlIndex);
        outBuffer = outBuffer.slice(nlIndex + 1);
        if (line.trim()) {
          try {
            this.#routeServerMessage(serverName, JSON.parse(line));
          } catch (e) {
            console.error(`[${serverName}] Failed to broadcast event:`, e.message);
          }
        }
      }
    });
  }

  /**
   * @param {string} serverName
   * @param {Error} error
   */
  #rejectPending(serverName, error) {
    for (let [key, req] of this.pendingRequests) {
      if (key.startsWith(`${serverName}:`)) {
        this.pendingRequests.delete(key);
        req.watchdog?.stop();
        req.reject(error);
      }
    }
  }

  sendToChild(serverName, msg) {
    let s = this.servers.get(serverName);
    if (s && s.process && s.process.stdin.writable) {
      // A concurrently-dying child can pass the `writable` check yet reject the write (EPIPE); the
      // stdin `error` handler (spawnServer) catches the async case, this guards the sync throw.
      try {
        s.process.stdin.write(JSON.stringify(msg) + '\n');
      } catch (err) {
        if (err?.code !== 'EPIPE') throw err;
      }
    }
  }

  #routeTaskEvent(msg, wake) {
    this.taskRouter?.route(msg);
    if (!wake || !msg.params?.taskId) return;
    this.ensureWorkflowReconcileTick();
    this.workflowBoardService?.reconcileTick?.requestTick?.();
  }

  /**
   * A message from a server (child stdout or in-process): answers to internal requests resolve them, task
   * events go to the task router, everything goes to the multiplexers.
   * @param {string} serverName
   * @param {object} msg
   */
  #routeServerMessage(serverName, msg) {
    if (msg.id && this.pendingRequests.has(`${serverName}:${msg.id}`)) {
      let req = this.pendingRequests.get(`${serverName}:${msg.id}`);
      if (req.watchdog) req.watchdog.stop();
      this.pendingRequests.delete(`${serverName}:${msg.id}`);
      req.resolve(msg.result || msg);
      return;
    }
    // Only Agent Pool reports tasks: another server must not write a task record.
    if (serverName === 'agent-pool' && msg.method === 'notifications/task/event') this.#routeTaskEvent(msg, true);
    for (let cb of this.multiplexerCallbacks) {
      cb(serverName, msg);
    }
  }

  /**
   * Register an in-process MCP server for the lifetime of its owner (a plugin): the hub lists and calls its
   * tools like a child server's, and the health check leaves it alone. Returns the disposer that withdraws it.
   * @param {string} name
   * @param {{ request: (method: string, params?: object) => Promise<object> }} server
   * @returns {() => void}
   */
  registerServer(name, server) {
    if (this.servers.has(name)) throw new Error(`Server "${name}" already exists`);
    let answer = (data) => {
      let msg = JSON.parse(data);
      if (msg.id === undefined || !msg.method) return;
      Promise.resolve()
        .then(() => server.request(msg.method, msg.params))
        .then(result => ({
          jsonrpc: '2.0',
          id: msg.id,
          result,
        }), error => ({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32603,
            message: error.message,
          },
        }))
        .then((reply) => {
          if (this.servers.get(name) === entry) this.#routeServerMessage(name, reply);
        });
    };
    let entry = {
      command: 'in-process',
      args: [],
      color: `hsl(${Math.floor(Math.random() * 360)}, 65%, 55%)`,
      agents: 0,
      pid: null,
      inProcess: true,
      process: {
        stdin: {
          writable: true,
          write: answer,
        },
        kill: () => {},
      },
    };
    this.servers.set(name, entry);
    if (this.onServerChange) this.onServerChange('add', name);
    this.onServerConnected?.(name);
    return () => {
      if (this.servers.get(name) !== entry) return;
      this.servers.delete(name);
      if (this.onServerChange) this.onServerChange('remove', name);
    };
  }

  /**
   * Send a request to a child server and wait for the response.
   * @param {string} serverName
   * @param {string} method
   * @param {object} params
   * @param {number} [timeout=5000] inactivity limit in milliseconds
   * @param {Object} [options]
   * @param {() => Promise<boolean>|boolean} [options.keepAlive] asked when the limit passes; a true answer re-arms
   *   the limit, so a request that still progresses is not timed out
   * @returns {Promise<object>}
   */
  requestFromChild(serverName, method, params, timeout = 5000, options = {}) {
    let server = this.servers.get(serverName);
    if (server && !server.process && !server.inProcess && server.startedOnce && !server.stopped) {
      return this.#startAgain(serverName).then(() => this.#requestRunning(serverName, method, params, timeout, options));
    }
    return this.#requestRunning(serverName, method, params, timeout, options);
  }

  #requestRunning(serverName, method, params, timeout, options = {}) {
    return new Promise((resolve, reject) => {
      let s = this.servers.get(serverName);
      if (!s || !s.process) {
        return reject(serverNotRunning(serverName, s));
      }
      if (method === 'tools/call') assertGraphCallPath(serverName, params?.arguments, () => readScanSettings(getStateGraph()));
      let id = this.nextRequestId++;
      let startTime = Date.now();
      let key = `${serverName}:${id}`;
      
      let wd = createWatchdog(async () => {
        if (!this.pendingRequests.has(key)) return;
        if (await progressing(options.keepAlive)) {
          if (this.pendingRequests.has(key)) wd.kick();
          return;
        }
        if (this.pendingRequests.has(key)) {
          this.pendingRequests.delete(key);
          reject(new Error('Timeout'));
        }
      }, timeout);

      this.pendingRequests.set(`${serverName}:${id}`, { 
        resolve: (result) => {
          if (method === 'tools/call') {
            logTrajectory(serverName, method, params, result, Date.now() - startTime);
          }
          resolve(result);
        }, 
        reject,
        watchdog: wd
      });

      this.sendToChild(serverName, {
        jsonrpc: '2.0',
        id,
        method,
        params,
      });
    });
  }

  getInstances() {
    let list = [];
    for (let [name, settings] of this.servers.entries()) {
      list.push({
        name,
        prefix: `/${name}`,
        command: settings.command,
        args: settings.args,
        color: settings.color,
        agents: settings.agents,
        pid: settings.pid,
        connected: false,
      });
    }
    return list;
  }

  /**
   * Hot-install a new MCP server without restarting the portal.
   * Registers, spawns, and persists to config.
   * @param {string} name
   * @param {{ command: string, args?: string[], env?: object }} def
   */
  addServer(name, def) {
    if (this.servers.has(name)) {
      throw new Error(`Server "${name}" already installed`);
    }
    if (!def.command) {
      throw new Error('Missing "command" in server definition');
    }
    let settings = {
      ...def,
      args: def.args || [],
      color: `hsl(${Math.floor(Math.random() * 360)}, 65%, 55%)`,
      agents: 0,
      pid: null,
      process: null,
      crashes: 0,
      respawnTimer: null,
    };
    this.servers.set(name, settings);
    this.spawnServer(name);
    this.#persistConfig([name]);
    if (this.onServerChange) this.onServerChange('add', name);
  }

  /**
   * Hot-remove an MCP server — stop and unregister.
   * @param {string} name
   */
  removeServer(name) {
    if (this.servers.has(name)) {
      let s = this.servers.get(name);
      if (s.process) {
        try { process.kill(-s.process.pid, 'SIGTERM'); } catch (e) {}
      }
      this.servers.delete(name);
      this.#persistConfig([name]);
      if (this.onServerChange) this.onServerChange('remove', name);
      this.broadcastMonitor({ jsonrpc: '2.0', method: 'event', params: { type: 'config_update', tool: name } });
    }
  }

  addMultiplexerCallback(cb) {
    this.multiplexerCallbacks.add(cb);
  }

  removeMultiplexerCallback(cb) {
    this.multiplexerCallbacks.delete(cb);
  }

  /**
   * Write the named servers' current definitions (or their removal) to the shared settings file. Only these
   * entries change, so servers another portal process added or removed meanwhile are kept.
   * @param {string[]} names
   */
  #persistConfig(names) {
    try {
      updateConfig((config) => {
        config.mcpServers = config.mcpServers || {};
        for (let name of names) {
          let s = this.servers.get(name) || this.inactiveServers.get(name);
          if (!s) {
            delete config.mcpServers[name];
            continue;
          }
          if (s.isRemote || s.inProcess) continue; // remote WS clients and plugin-registered servers are not settings
          config.mcpServers[name] = {
            command: s.command,
            args: s.args,
            ...(s.env ? { env: s.env } : {}),
          };
        }
      });
    } catch (err) {
      console.error('[Marketplace] Failed to persist config:', err.message);
    }
  }

  broadcastMonitor(msg) {
    let data = JSON.stringify(msg);
    for (let client of this.monitors) {
      try {
        if (client.readyState === 1) client.send(data);
      } catch (err) {
        this.monitors.delete(client);
      }
    }
  }

  handleStateWs(req, socket, head) {
    let wss = new WebSocketServer({ noServer: true });
    wss.handleUpgrade(req, socket, head, (ws) => {
      this.#stateClients.add(ws);
      ws._pendingMessages = 0;

      let sg = getStateGraph();
      let url = new URL(req.url, 'http://localhost');
      let since = Number(url.searchParams.get('since'));
      let samePublisher = url.searchParams.get('epoch') === this.#stateEpoch;
      let patches = samePublisher && Number.isSafeInteger(since) && since > 0 && since <= sg.version
        ? sg.getPatches(since) : null;
      if (patches) {
        for (let { v, ops } of patches) ws.send(JSON.stringify(this.#statePatch(v, ops)));
      } else {
        ws.send(JSON.stringify({
          jsonrpc: '2.0',
          method: 'snapshot',
          params: { ...browserSnapshot(sg), epoch: this.#stateEpoch, serverVersion: SERVER_VERSION },
        }));
      }

      ws.on('close', () => this.#stateClients.delete(ws));
      ws.on('error', () => this.#stateClients.delete(ws));

      // Handle incoming mutations from client
      ws.on('message', (raw) => {
        try {
          let msg = JSON.parse(raw.toString());
          if (msg.method === 'commit' && Array.isArray(msg.params?.ops)) {
            let ops = msg.params.ops;
            if (!browserWritable(ops)) return;
            if (!touchesLimitState(ops)) {
              sg.commit(ops, msg.params?.source || 'browser');
              return;
            }
            let caller = resolveRequestCaller(req, { ownPage: localOwnerPage });
            let refusal = callerRefusal(caller, 'settings.limits');
            if (refusal) {
              journalOrLog(sg, { caller, action: 'settings.limits', target: 'state.ws', result: 'refused', reason: refusal });
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32003, message: refusal } }));
              return;
            }
            sg.commit(ops, msg.params?.source || 'browser');
            journalOrLog(sg, { caller, action: 'settings.limits', target: 'state.ws', result: 'accepted', reason: null });
          }
        } catch (err) {
          console.error('[StateWS] message error:', err.message);
        }
      });
    });
  }

  /**
   * Initialize StateGraph commit listener for versioned WS broadcast.
   * Call once after constructor.
   */
  initStateSync() {
    let sg = getStateGraph();
    // Board facts (stage, owner command, decision, revision, intake, waits, pause, checkpoint) in their chats.
    attachBoardChatProjection(sg, {
      waitingOf: (cardId) => {
        try {
          return this.workflowBoardService?.cardWaiting?.(cardId);
        } catch {
          return undefined;
        }
      },
    });
    const { MAX_WS_QUEUE } = /** @type {any} */ (
      /** @type {typeof import('../state-graph.js')} */ ({MAX_WS_QUEUE: 500})
    );

    sg.on('commit', ({ v, ops }) => {
      let msg = JSON.stringify(this.#statePatch(v, ops));
      for (let client of this.#stateClients) {
        try {
          if (client.readyState !== 1) {
            this.#stateClients.delete(client);
            continue;
          }
          // Backpressure: disconnect slow clients
          client._pendingMessages = (client._pendingMessages || 0) + 1;
          if (client._pendingMessages > MAX_WS_QUEUE) {
            console.warn('[StateWS] Backpressure: disconnecting slow client');
            client.close(4001, 'Too slow');
            this.#stateClients.delete(client);
            continue;
          }
          client.send(msg, () => { client._pendingMessages--; });
        } catch {
          this.#stateClients.delete(client);
        }
      }
    });
  }

  handleUpgrade(req, socket, head) {
    let url = new URL(req.url, 'http://localhost');
    let parts = url.pathname.split('/').filter(Boolean);
    
    if (parts[0] === 'mcp-ws') {
      this.handleIdeWs(req, socket, head);
      return true;
    }

    if (parts[0] === 'ws' && parts[1] === 'client') {
      this.handleRemoteClient(req, socket, head);
      return true;
    }

    if (parts[0] === 'ws' && parts[1] === 'chat') {
      this.chatWsServer.handleUpgrade(req, socket, head);
      return true;
    }

    if (parts[0] === 'ws' && parts[1] === 'state') {
      this.handleStateWs(req, socket, head);
      return true;
    }

    let serverName = parts[0];

    if (this.servers.has(serverName)) {
      if (parts[1] === 'ws' && parts[2] === 'monitor') {
        this.handleMonitor(serverName, req, socket, head);
        return true;
      }
    }
    return false;
  }

  /**
   * Install the guarded tool-call router of the HTTP gateway. Sockets that present a task secret route every tools/call
   * through it, so the WebSocket and HTTP paths share one guard and one journal.
   * @param {(toolName: string, args: object, options: object) => Promise<object>} router
   */
  setToolCallRouter(router) {
    this.toolCallRouter = router;
  }

  handleIdeWs(req, socket, head) {
    let wss = new WebSocketServer({ noServer: true });
    wss.handleUpgrade(req, socket, head, (ws) => {
      this.trackMcpClient(ws);
      ws.on('close', () => this.untrackMcpClient(ws));
      ws.on('error', () => this.untrackMcpClient(ws));
      let presented = req.headers[TASK_SECRET_HEADER];
      let taskSecret = presented === undefined ? undefined : String(presented);
      let multiplexer = new MCPMultiplexer(this, ws, { taskSecret });
      multiplexer.listen();
      // Project registration happens in multiplexer on initialize (from IDE roots)
    });
  }

  handleMonitor(serverName, req, socket, head) {
    let wss = new WebSocketServer({ noServer: true });
    wss.handleUpgrade(req, socket, head, (ws) => {
      this.monitors.add(ws);
      let s = this.servers.get(serverName);
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        method: 'snapshot',
        params: {
          state: {
            project: {
              name: serverName,
              path: s.args.join(' '),
              color: s.color,
              agents: s.agents,
              pid: s.pid,
            },
          },
        },
      }));
      ws.on('close', () => this.monitors.delete(ws));
    });
  }

  handleRemoteClient(req, socket, head) {
    let wss = new WebSocketServer({ noServer: true });
    wss.handleUpgrade(req, socket, head, (ws) => {
      let remoteId = `remote-${Math.random().toString(36).substr(2, 6)}`;
      
      let virtualServer = {
        command: 'remote-client',
        args: [req.socket.remoteAddress],
        color: `hsl(${Math.floor(Math.random() * 360)}, 70%, 50%)`,
        agents: 1,
        pid: 'remote',
        isRemote: true,
        process: {
          stdin: {
            writable: true,
            write: (data) => {
              if (ws.readyState === 1) ws.send(data.trim());
            }
          },
          kill: () => ws.close()
        }
      };
      // One line per connection, and never a part of a message: a JSON error quotes the text it could not read.
      let reported = false;
      let report = (problem) => {
        if (reported) return;
        reported = true;
        console.error(`[mcp-proxy] ${remoteId}: ${problem}; further problems of this connection are not logged`);
      };
      
      this.servers.set(remoteId, virtualServer);

      ws.on('message', (data) => {
        let msg = parsedMessage(data);
        if (!msg) {
          report('ignored a message that is not a JSON object');
          return;
        }
        try {
          this.#routeServerMessage(remoteId, msg);
        } catch (error) {
          report(`could not handle a message (${error?.name})`);
        }
      });

      // A broken or oversized frame; the socket closes itself after this event.
      ws.on('error', error => report(`connection error (${/** @type {any} */ (error).code})`));

      ws.on('close', () => {
        this.servers.delete(remoteId);
        this.#rejectPending(remoteId, serverNotRunning(remoteId, virtualServer));
      });
      this.onServerConnected?.(remoteId);
    });
  }


  /**
   * Intentionally stop a server (no respawn).
   * @param {string} serverName
   */
  stopServer(serverName) {
    let s = this.servers.get(serverName);
    if (!s) return;
    if (s.respawnTimer) clearTimeout(s.respawnTimer);
    s.respawnTimer = null;
    s.crashes = 0;
    s.stopped = true;
    if (s.process) {
      try { process.kill(-s.process.pid, 'SIGTERM'); } catch (e) {
        try { s.process.kill('SIGTERM'); } catch (e2) {}
      }
    }
  }

  // ── Health Check ────────────────────────────────────

  /**
   * Start periodic health checks for all running servers.
   * Pings every 30s, alerts after 3 consecutive failures.
   */
  startHealthCheck() {
    if (this.#healthInterval) return;
    this.#healthFailures = new Map();
    this.#healthInterval = setInterval(() => this.#runHealthCheck(), 30000);
    // First check after 10s (let servers initialize)
    createWatchdog(() => this.#runHealthCheck(), 10000);
  }

  stopHealthCheck() {
    if (this.#healthInterval) {
      clearInterval(this.#healthInterval);
      this.#healthInterval = null;
    }
  }

  async #runHealthCheck() {
    let results = {};

    for (let [name, s] of this.servers) {
      if (s.isRemote || s.inProcess || !s.process) {
        results[name] = { status: s.isRemote ? 'remote' : s.inProcess ? 'in-process' : 'stopped' };
        continue;
      }

      try {
        let start = Date.now();
        await this.requestFromChild(name, 'tools/list', {});
        let latency = Date.now() - start;
        this.#healthFailures.set(name, 0);
        results[name] = { status: 'healthy', latency };
      } catch (err) {
        let fails = (this.#healthFailures.get(name) || 0) + 1;
        this.#healthFailures.set(name, fails);
        results[name] = { status: 'unhealthy', failures: fails, error: err.message };

        if (fails === 3) {
          console.error(`[HealthCheck] "${name}" unresponsive after 3 consecutive failures`);
          this.pluginLoader.dispatchAlert({
            type: 'health',
            server: name,
            message: `Server "${name}" failed 3 consecutive health checks. Last error: ${err.message}`,
            failures: fails,
          });
        }
      }
    }

    this.broadcastMonitor({
      jsonrpc: '2.0',
      method: 'health',
      params: results,
    });
  }

  /**
   * Get current health status snapshot.
   * @returns {Record<string, { status: string, latency?: number, failures?: number }>}
   */
  getHealthStatus() {
    let results = {};
    for (let [name, s] of this.servers) {
      if (s.isRemote) {
        results[name] = { status: 'remote' };
      } else if (s.inProcess) {
        results[name] = { status: 'in-process' };
      } else if (!s.process) {
        results[name] = { status: 'stopped' };
      } else {
        let fails = this.#healthFailures?.get(name) || 0;
        results[name] = { status: fails > 0 ? 'degraded' : 'healthy', failures: fails, runtime: s.launchInfo || null };
      }
    }
    return results;
  }

  /** Stop all servers and adapters. */
  stopAll() {
    this.stopHealthCheck();
    this.#stopTrackerRows?.();
    this.#stopTrackerRows = null;
    if (this.workflowBoardService?.reconcileTick) {
      try { this.workflowBoardService.reconcileTick.stop(); } catch {}
    }
    for (let name of this.servers.keys()) {
      this.stopServer(name);
    }
    if (this.adapterPool) {
      this.adapterPool.destroy();
    }
    if (this.pluginLoader) {
      this.pluginLoader.destroyAll().catch(err => console.error('[MCPProxy] Plugin destroy error:', err));
    }
  }
}

export default MCPProxyManager;
