import { readFileSync } from 'node:fs';
import { AsyncResource } from 'node:async_hooks';
import { resolve, join } from 'node:path';
import { startWebServer } from './web-server.js';
import { cancelBackendRestart, removeOwnedGatewayPid, setBackendShutdown } from './restart-backend.js';
import { writePortFile, removePortFile, readPortFile } from './backend-lifecycle.js';
import { ensureGatewayAlive, getGatewayPort, localGatewayDisabled } from './local-gateway.js';
import { registerLocal } from './mdns.js';
import { localToolToken } from './local-tool-token.js';
import { getStateGraph } from '../state-graph.js';
import { attachRuntimeContinuity, claimRuntimeGeneration, runtimePortFields } from '../runtime-continuity/runtime-continuity.js';

const projectRoot = resolve(process.argv[2] || '.');
const gatewayRoot = process.env.PORTAL_LOCAL_GATEWAY_DIR
  || join(process.env.HOME || process.env.USERPROFILE || '/tmp', '.local-gateway');
// Shutdown must join Pool cleanup outside any active Pool hook context.
let shutdownScope = new AsyncResource('PortalBackendShutdown');

{
  let { agentStartRefusal, reportRefusedStart } = await import('./agent-start-guard.js');
  let refusal = agentStartRefusal();
  if (refusal) {
    console.error(refusal);
    await reportRefusedStart();
    process.exit(1);
  }
}

// The generation is claimed before the state loads, so a backend of an older generation is fenced at once.
claimRuntimeGeneration();

// Only remove port file if it belongs to THIS process (prevents restart race)
function cleanup() {
  try {
    const data = readPortFile(projectRoot);
    if (data && data.pid === process.pid) {
      removePortFile(projectRoot);
    }
  } catch { /* non-critical */ }
  try {
    removeOwnedGatewayPid(gatewayRoot);
  } catch (error) {
    console.error('[portal] Could not remove the owned gateway PID file:', error.message);
  }
}

process.on('exit', cleanup);
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

// Start the web server and MCP Proxy Manager
let stopping = false;
let exitCode = 0;
let exitPromise;
let startupComplete = false;
let checkInterval;
let gatewayHeartbeat;
let continuity;
let _portalAdvert = null;
const {
  server,
  proxyManager,
  networkAccess,
  shutdown: shutdownWeb,
} = startWebServer(projectRoot, {
  onShutdownRequested: requestBackendExit,
});

function stopBackend() {
  if (stopping) return shutdownScope.runInAsyncScope(shutdownWeb);
  stopping = true;
  clearInterval(checkInterval);
  clearInterval(gatewayHeartbeat);
  try {
    continuity?.stop();
  } catch (error) {
    console.error('[portal] Could not stop runtime monitoring:', error);
  }
  try {
    _portalAdvert?.cleanup?.();
    _portalAdvert = null;
  } catch (error) {
    console.error('[portal] Could not release the gateway advertisement:', error);
  }
  return shutdownScope.runInAsyncScope(shutdownWeb);
}

function requestBackendExit(code) {
  exitCode = Math.max(exitCode, code);
  let closing = stopBackend();
  let cancelled = cancelBackendRestart();
  if (!exitPromise) {
    exitPromise = Promise.allSettled([
      closing,
      cancelled,
    ]).then(([
      closeResult,
      cancelResult,
    ]) => {
      let failed = false;
      if (closeResult.status === 'rejected') {
        failed = true;
        console.error('[portal] Backend shutdown failed:', closeResult.reason);
      }
      if (cancelResult.status === 'rejected') {
        failed = true;
        console.error('[portal] Restart cancellation failed:', cancelResult.reason);
      } else if (cancelResult.value?.ok === false) {
        failed = true;
      }
      process.exit(failed ? 1 : exitCode);
    });
  }
  return exitPromise;
}

function onSignal() {
  return requestBackendExit(0);
}

setBackendShutdown(stopBackend);

function startProxy() {
  if (stopping || startupComplete) return;
  startupComplete = true;
  try {
    proxyManager.startAllServers();
  } catch (error) {
    console.error('[portal] Proxy startup failed:', error);
    void requestBackendExit(1);
  }
}
if (server.listening) startProxy();
else server.once('listening', startProxy);
if (!stopping) {
  continuity = attachRuntimeContinuity({
    stateGraph: getStateGraph(),
    proxyManager,
    projectRoot,
    getPort: () => server.address()?.port ?? null,
  });
}

// Start Telegram Gateway (will naturally skip if no token)
if (!stopping) {
  import('../gateways/telegram.js').then(m => {
    if (stopping) return;
    m.startTelegramGateway(proxyManager);
  }).catch(err => {
    console.error('[portal] Failed to load Telegram gateway:', err.message);
  });

  try {
    localToolToken();
  } catch (err) {
    console.error('[portal] Local tool token unavailable, the CLI will act unidentified:', err.message);
  }
}

// Wait for port to be assigned, then write port file
if (!stopping) checkInterval = setInterval(() => {
  if (stopping) return;
  const addr = server.address();
  if (addr) {
    clearInterval(checkInterval);
    writePortFile(projectRoot, addr.port, networkAccess, runtimePortFields());
  }
}, 50);

// Keep the local-gateway router (portal.local) alive independently of any single backend. ensureGatewayAlive
// is a no-op when a live gateway already owns the listener and re-hosts it here otherwise, so if the backend
// that happened to host the gateway dies, the next surviving backend re-hosts it within one heartbeat — and
// routes stay fresh across backend restarts (portal.local no longer drops with the backend).
// With PORTAL_LOCAL_GATEWAY=off the backend neither hosts the gateway nor announces portal.local.
let usesLocalGateway = !stopping && !localGatewayDisabled();
if (usesLocalGateway) ensureGatewayAlive();

// Keep portal.local advertised whenever THIS backend hosts the gateway. The gateway-host setup only
// advertised the name on the no-projectName registerService path; a backend that TAKES OVER :80 via
// ensureGatewayAlive never re-advertised, so portal.local stopped resolving on every backend restart
// while :80 kept serving (the observed "up but unreachable by name" split-brain). Close that gap: own
// the advert while we own the gateway pid, drop it when we don't, and re-assert if the advertiser was
// reaped while we still host. Best-effort — advert maintenance must never crash the backend.
function _gatewayHostPid() {
  try {
    return JSON.parse(readFileSync(join(gatewayRoot, 'gateway.pid'), 'utf8'))?.pid ?? null;
  } catch { return null; }
}
function _portalAdvertAlive() {
  // macOS advertises via a `dns-sd` child that can be reaped independently; its handle reports whether that
  // child still runs. Other platforms use an in-process responder (Node UDP) / avahi child, so the handle is the signal.
  return Boolean(_portalAdvert) && (_portalAdvert.alive?.() ?? true);
}
function maintainPortalAdvert() {
  try {
    if (_gatewayHostPid() === process.pid) {
      if (!_portalAdvert || !_portalAdvertAlive()) _portalAdvert = registerLocal('portal.local', getGatewayPort(), gatewayRoot);
    } else if (_portalAdvert) {
      try { _portalAdvert.cleanup?.(); } catch { /* best effort */ }
      _portalAdvert = null;
    }
  } catch { /* best effort */ }
}
if (usesLocalGateway) {
  maintainPortalAdvert();
  gatewayHeartbeat = setInterval(() => {
    if (stopping) return;
    ensureGatewayAlive();
    maintainPortalAdvert();
  }, 10000);
  gatewayHeartbeat.unref();
}
