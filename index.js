#!/usr/bin/env node

import { claimStdoutForEndpoint, supervisorPid, watchSupervisor } from './src/node/server/desktop-service.js';

// A desktop shell supervising this backend, `--web` or PORTAL_WEB_ONLY=1 run the web backend even without a TTY;
// otherwise a piped stdin means an IDE MCP client.
let supervisor = supervisorPid();
let forceWeb = Boolean(supervisor) || process.env.PORTAL_DESKTOP_MANAGED === '1' ||
  process.env.PORTAL_DESKTOP_TRIAL !== undefined ||
  process.argv.includes('--web') || process.env.PORTAL_WEB_ONLY === '1';
let isIDEMode = !process.stdin.isTTY && !forceWeb;
let reportEndpoint = supervisor ? claimStdoutForEndpoint() : null;

if (isIDEMode) {
  console.log = function (...args) {
    console.error(...args);
  };
}

import process from 'node:process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureBackend, startStdioProxy, writePortFile, removePortFile } from './src/node/server/backend-lifecycle.js';

const PORT_PUBLICATION_FILE = join(
  process.env.PORTAL_LOCAL_GATEWAY_DIR
    || join(process.env.HOME || process.env.USERPROFILE || '/tmp', '.local-gateway'),
  'backends',
  'portal.json',
);

let isMaster = process.argv.includes('--master');
let connectArgIndex = process.argv.indexOf('--connect');
let connectUrl = connectArgIndex > -1 ? process.argv[connectArgIndex + 1] : null;

function normalizeRootUri(uri) {
  if (!uri || typeof uri !== 'string') return null;
  let root = uri.startsWith('file://') ? uri.slice(7) : uri;
  try {
    root = decodeURIComponent(root);
  } catch {
    // Keep the raw path if decoding fails.
  }
  return root && root !== '/' ? root : null;
}

function readInitializeRoot(chunks) {
  let buf = Buffer.concat(chunks);
  let text = buf.toString('utf8');
  let messages = [];

  if (/^Content-Length:/i.test(text)) {
    let offset = 0;
    while (offset < buf.length) {
      let rest = buf.slice(offset).toString('utf8');
      let headerEnd = rest.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      let header = rest.slice(0, headerEnd);
      let match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) break;
      let length = Number(match[1]);
      let bodyStart = offset + Buffer.byteLength(rest.slice(0, headerEnd + 4), 'utf8');
      if (buf.length < bodyStart + length) break;
      messages.push(buf.slice(bodyStart, bodyStart + length).toString('utf8'));
      offset = bodyStart + length;
    }
  } else {
    messages = text.split('\n').map(line => line.trim()).filter(Boolean);
  }

  for (let raw of messages) {
    try {
      let msg = JSON.parse(raw);
      if (msg.method !== 'initialize') continue;
      let roots = msg.params?.roots || msg.params?.capabilities?.roots;
      let root = Array.isArray(roots) ? normalizeRootUri(roots[0]?.uri) : null;
      if (root) return root;
    } catch {
      // Ignore partial frames and non-JSON lines.
    }
  }
  return null;
}

async function waitForInitializeRoot(chunks, timeoutMs = 750) {
  let start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let root = readInitializeRoot(chunks);
    if (root) return root;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return readInitializeRoot(chunks);
}

async function fallbackProjectRoot() {
  const { fileURLToPath } = await import('node:url');
  const { dirname } = await import('node:path');
  return dirname(fileURLToPath(import.meta.url));
}

function createStandaloneShutdown(shutdownWeb, stopLocalServices) {
  let exitCode = 0;
  let exitPromise = null;

  function stopAndExit(code) {
    exitCode = Math.max(exitCode, code);
    if (exitPromise) return exitPromise;
    exitPromise = Promise.resolve().then(shutdownWeb).then(
      () => process.exit(exitCode),
      error => {
        console.error('[portal] Shutdown cleanup failed:', error);
        process.exit(1);
      },
    );
    if (!stopLocalServices()) exitCode = 1;
    return exitPromise;
  }

  function onSignal() {
    return stopAndExit(0);
  }

  return {
    stopAndExit,
    onSignal,
  };
}

function readPortPublication() {
  try {
    return readFileSync(PORT_PUBLICATION_FILE, 'utf8');
  } catch {
    return null;
  }
}

async function main() {
  let projectRoot = process.cwd();

  if (isIDEMode) {
    let earlyChunks = [];
    let bufferEarlyChunk = chunk => earlyChunks.push(Buffer.from(chunk));
    process.stdin.on('data', bufferEarlyChunk);

    try {
      let rootFromInitialize = await waitForInitializeRoot(earlyChunks);
      if (rootFromInitialize) {
        projectRoot = rootFromInitialize;
        console.error(`[portal] Workspace root from MCP initialize: ${projectRoot}`);
      } else if (projectRoot === '/') {
        // Guard: never use '/' as project root — filesystem is read-only on macOS
        // and child processes (agent-pool) will fail writing temp files there.
        projectRoot = await fallbackProjectRoot();
        console.error(`[portal] CWD is / and no MCP roots arrived, using package dir: ${projectRoot}`);
      }

      // 1. Ensure backend is running (singleton pattern)
      let port = await ensureBackend(projectRoot);
      
      // 2. Start thin proxy connecting to the backend's /mcp-ws
      console.error(`✅ [portal] Connected to singleton backend on port ${port}`);
      console.error('✅ mcp-agent-portal aggregator started. Web UI available at http://portal.local/');
      process.stdin.off('data', bufferEarlyChunk);
      startStdioProxy(port, earlyChunks, {
        persistentStartupRetry: true,
        resolvePort: () => ensureBackend(projectRoot),
      });
    } catch (err) {
      process.stdin.off('data', bufferEarlyChunk);
      console.error(`🔴 [portal] Failed to connect to backend:`, err.message);
      process.exit(1);
    }
  } else {
    let { agentStartRefusal, reportRefusedStart } = await import('./src/node/server/agent-start-guard.js');
    let refusal = agentStartRefusal();
    if (refusal) {
      console.error(refusal);
      await reportRefusedStart();
      process.exit(1);
    }

    // Guard: never use '/' as project root — filesystem is read-only on macOS
    // and child processes (agent-pool) will fail writing temp files there.
    if (projectRoot === '/') {
      projectRoot = await fallbackProjectRoot();
      console.error(`[portal] CWD is /, using package dir: ${projectRoot}`);
    }

    // Terminal mode: run the backend directly (attached)
    console.log('🌐 Running in web-only mode (no IDE detected)');
    let desktopRuntime = Boolean(supervisor || process.env.PORTAL_DESKTOP_MANAGED === '1' ||
      process.env.PORTAL_DESKTOP_TRIAL !== undefined ||
      process.env.PORTAL_RUNTIME_GENERATION || process.env.PORTAL_RUNTIME_ACTIVATION);
    let desktopTrial = null;
    let continuity = null;
    if (process.env.PORTAL_CONFIG_REQUIRED === '1') {
      let { readRequiredPortalConfig } = await import('./src/node/ops/config-file.js');
      readRequiredPortalConfig();
    }
    if (desktopRuntime) {
      process.env.PORTAL_BACKEND = '1';
      let { beginDesktopTrial } = await import('./src/node/runtime-continuity/desktop-trial.js');
      desktopTrial = beginDesktopTrial();
      continuity = await import('./src/node/runtime-continuity/runtime-continuity.js');
      continuity.claimRuntimeGeneration();
    }
    const { startWebServer } = await import('./src/node/server/web-server.js');
    
    if (isMaster) {
      process.env.PORTAL_MODE = 'master';
      console.log('🌐 Starting in MASTER mode');
    } else if (connectUrl) {
      process.env.PORTAL_MODE = 'client';
      console.log(`🌐 Starting in CLIENT mode, connecting to: ${connectUrl}`);
    } else {
      process.env.PORTAL_MODE = 'standalone';
    }

    let standaloneShutdown;
    let {
      server,
      proxyManager,
      networkAccess,
      startBackgroundServices,
      shutdown: shutdownWeb,
    } = startWebServer(projectRoot, {
      desktopTrial,
      onShutdownRequested: code => standaloneShutdown.stopAndExit(code),
    });
    let stopping = false;
    let stopTrialWatch;
    let checkInterval;
    let localFailures = [];
    let ownedPublication = null;
    let usesLocalGateway = process.env.PORTAL_LOCAL_GATEWAY !== 'off';
    function stopLocalServices() {
      if (stopping) return localFailures.length === 0;
      stopping = true;
      clearInterval(checkInterval);
      let release = (operation) => {
        try {
          operation();
        } catch (error) {
          localFailures.push(error);
          console.error('[portal] Standalone cleanup failed:', error);
        }
      };
      release(() => stopTrialWatch?.());
      release(() => continuity?.runtimeContinuity()?.stop());
      if (ownedPublication && usesLocalGateway && !desktopTrial?.held) {
        release(() => {
          if (readPortPublication() === ownedPublication) removePortFile(projectRoot);
          ownedPublication = null;
        });
      }
      return localFailures.length === 0;
    }
    function publishPort(port) {
      if (stopping || !usesLocalGateway || desktopTrial?.held) return;
      writePortFile(projectRoot, port, networkAccess, continuity?.runtimePortFields());
      let publication = readPortPublication();
      let record;
      try {
        record = JSON.parse(publication);
      } catch (error) {
        throw new Error('Could not verify the portal port publication.', { cause: error });
      }
      if (record?.pid !== process.pid || record.port !== port) {
        throw new Error('The portal port publication is missing or belongs to another process.');
      }
      ownedPublication = publication;
    }
    standaloneShutdown = createStandaloneShutdown(shutdownWeb, stopLocalServices);
    let {
      stopAndExit,
      onSignal,
    } = standaloneShutdown;
    process.on('exit', stopLocalServices);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      let { localToolToken } = await import('./src/node/server/local-tool-token.js');
      localToolToken();
    } catch (err) {
      console.error('[portal] Local tool token unavailable, the CLI will act unidentified:', err.message);
    }
    if (continuity) {
      let { getStateGraph } = await import('./src/node/state-graph.js');
      continuity.attachRuntimeContinuity({
        stateGraph: getStateGraph(),
        proxyManager,
        projectRoot,
        getPort: () => server.address()?.port ?? null,
      });
    }

    let workStarted = false;
    async function startAttachedWork() {
      if (stopping || workStarted || desktopTrial?.held
        || (!server.listening && (desktopTrial || !connectUrl))) return;
      workStarted = true;
      if (desktopTrial) proxyManager.resumeStartupEffects();
      startBackgroundServices();
      if (connectUrl) {
        const { startWSClient } = await import('./src/node/discovery/ws-client.js');
        if (stopping) return;
        startWSClient(connectUrl, proxyManager);
      } else {
        // Child agents use this installation's listener even without the shared gateway.
        let address = server.address();
        if (!address || typeof address === 'string') throw new Error('Portal listener has no TCP address');
        proxyManager.portalMcpUrl = `http://127.0.0.1:${address.port}/mcp`;
        proxyManager.startAllServers();
      }
    }
    function startWork() {
      startAttachedWork().catch(error => {
        console.error(`[portal] Startup failed: ${error.message}`);
        void stopAndExit(1);
      });
    }
    if (server.listening || (connectUrl && !desktopTrial)) startWork();
    else server.once('listening', startWork);
    if (!stopping) stopTrialWatch = desktopTrial?.watch(startWork);

    // A host-run installation with its own state (the desktop app) sets PORTAL_LOCAL_GATEWAY=off: it must not
    // become the backend that IDE clients and portal.local find, nor remove theirs on exit.
    let reportedEndpoint = false;
    if (!stopping) checkInterval = setInterval(() => {
      if (stopping) return;
      let addr = server.address();
      if (addr) {
        if (!reportedEndpoint) {
          reportEndpoint?.(addr.port);
          reportedEndpoint = true;
        }
        if (desktopTrial?.held) return;
        clearInterval(checkInterval);
        try {
          publishPort(addr.port);
        } catch (error) {
          console.error('[portal] Port publication failed:', error);
          void stopAndExit(1);
          return;
        }
        console.log(`✅ mcp-agent-portal started. Web UI: http://portal.local/`);
      }
    }, 50);

    // The supervising desktop shell is gone (even after a force quit): stop the backend and the agents it runs.
    if (supervisor) {
      watchSupervisor({
        pid: supervisor,
        onGone: () => {
          console.error(`[portal] desktop shell ${supervisor} is gone`);
          void stopAndExit(0);
        },
      });
    }
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
