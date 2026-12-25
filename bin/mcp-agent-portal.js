#!/usr/bin/env node

import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, resolve } from 'path';
import { spawn, execSync } from 'child_process';
import { readFileSync, existsSync, readdirSync, unlinkSync, writeFileSync } from 'fs';
import os from 'os';
import http from 'http';
import WebSocket from 'ws';
import {
  getAnthropicGatewayConfig,
  updateAnthropicGatewayConfig,
} from '../src/node/config-store.js';
import {
  META_TOOLS as PORTAL_META_TOOLS,
} from '../src/node/proxy/mcp-multiplexer.js';
import '../src/node/ops/isolation.js';
import { isProcessAlive } from '../src/node/ops/process.js';
import { callCliMcpEndpoint, resolveCliMcpEndpoint } from '../src/node/ops/cli-mcp-endpoint.js';
import { readTask, taskList, taskSucceeded } from '../src/node/ops/cli-tasks.js';
import { readLocalToolToken, TOOL_TOKEN_HEADER } from '../src/node/server/local-tool-token.js';
import { gatewayUpdater, gatewayView } from '../src/node/anthropic-gateway-settings.js';

let __filename = fileURLToPath(import.meta.url);
let __dirname = dirname(__filename);
let pkgPath = resolve(__dirname, '../package.json');
let pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
let scriptPath = resolve(__dirname, '../index.js');

let [, , command, ...args] = process.argv;

const LOCAL_GATEWAY_ROOT = process.env.PORTAL_LOCAL_GATEWAY_DIR
  ? resolve(process.env.PORTAL_LOCAL_GATEWAY_DIR)
  : resolve(os.homedir() || os.tmpdir(), '.local-gateway');
const SERVICES_PATH = resolve(LOCAL_GATEWAY_ROOT, 'services.json');
const BACKENDS_DIR = resolve(LOCAL_GATEWAY_ROOT, 'backends');
const GATEWAY_PID_PATH = resolve(LOCAL_GATEWAY_ROOT, 'gateway.pid');

const ESC = '\x1b[';
const c = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  cyan: `${ESC}36m`,
  cyanBright: `${ESC}96m`,
  white: `${ESC}37m`,
  gray: `${ESC}90m`,
};

function printLogo() {
  console.log(`
${c.cyanBright}${c.bold}   ___                     __     ___           __        __${c.reset}
${c.cyanBright}${c.bold}  / _ | ___ ____ ___  ___ / /_   / _ \\___  ____/ /____ _  / /${c.reset}
${c.white}${c.bold} / __ |/ _ \`/ -_) _ \\/ -_) __/  / ___/ _ \\/ __/ __/ _ \`/ / / ${c.reset}
${c.white}${c.bold}/_/ |_|\\_, /\\__/_//_/\\__/\\__/  /_/   \\___/_/  \\__/\\_,_/ /_/  ${c.reset}
${c.gray}      /___/  Unified MCP aggregator + AI agent runtime${c.reset}
`);
}

// ── Port Discovery ──────────────────────────────────────────────────

function isAlive(pid) {
  return isProcessAlive(pid);
}

function readJsonFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function livePort(entry) {
  if (entry?.port && isAlive(entry.pid)) return entry.port;
  return null;
}

function readServices() {
  return readJsonFile(SERVICES_PATH) || {};
}

function listBackendEntries() {
  try {
    if (!existsSync(BACKENDS_DIR)) return [];
    return readdirSync(BACKENDS_DIR)
      .filter(file => file === 'portal.json' || (file.startsWith('portal-') && file.endsWith('.json')))
      .map(file => {
        let entry = readJsonFile(resolve(BACKENDS_DIR, file));
        return entry ? { ...entry, file, path: resolve(BACKENDS_DIR, file), alive: isAlive(entry.pid) } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function listRouteEntries() {
  let portal = readServices()['portal.local'] || {};
  return Object.entries(portal.routes || {}).map(([route, entry]) => ({
    route,
    ...entry,
    alive: isAlive(entry?.pid),
  }));
}

function resolveProjectRef(projectRef = process.cwd()) {
  if (!projectRef || projectRef === '.') return resolve(process.cwd());
  try {
    return resolve(projectRef);
  } catch {
    return projectRef;
  }
}

function findWorkspaceBackend(projectRef = process.cwd(), { fallbackLatest = true } = {}) {
  let ref = resolveProjectRef(projectRef);
  let backends = listBackendEntries().filter(entry => entry.alive && entry.port);
  let exact = backends.find(entry => resolve(entry.project || '') === ref);
  if (exact) return exact;

  let byName = backends.find(entry => entry.name === projectRef || entry.project?.endsWith(`/${projectRef}`));
  if (byName) return byName;

  let routes = listRouteEntries().filter(entry => entry.alive && entry.port);
  let routeExact = routes.find(entry => resolve(entry.projectPath || '') === ref);
  if (routeExact) {
    return {
      ...routeExact,
      project: routeExact.projectPath,
      name: routeExact.projectName,
      mcpDirect: `http://127.0.0.1:${routeExact.port}/mcp`,
    };
  }

  return fallbackLatest ? backends.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null : null;
}

function getBackendPort() {
  const cwd = resolve(process.cwd());

  try {
    if (existsSync(SERVICES_PATH)) {
      const services = readServices();
      const portal = services['portal.local'];
      const directPort = livePort(portal);
      if (directPort) return directPort;

      const routes = Object.values(portal?.routes || {});
      const currentRoute = routes.find(route => resolve(route.projectPath || '') === cwd);
      const routePort = livePort(currentRoute);
      if (routePort) return routePort;

      for (const route of routes) {
        const port = livePort(route);
        if (port) return port;
      }
    }
  } catch {
    // ignore parse errors
  }

  try {
    const backends = listBackendEntries()
      .filter(entry => livePort(entry));

    const currentBackend = backends.find(entry => resolve(entry.project || '') === cwd);
    if (currentBackend) return currentBackend.port;

    backends.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return backends[0]?.port || null;
  } catch {
    // ignore discovery errors
  }
  return null;
}

// ── HTTP/WS Helpers ─────────────────────────────────────────────────

function parseFlags(argsArr) {
  let flags = {};
  let positional = [];
  for (let i = 0; i < argsArr.length; i++) {
    if (argsArr[i].startsWith('--')) {
      let key = argsArr[i].slice(2);
      let value = true;
      if (i + 1 < argsArr.length && !argsArr[i + 1].startsWith('--')) {
        value = argsArr[++i];
      }
      if (Object.hasOwn(flags, key)) {
        flags[key] = Array.isArray(flags[key]) ? [...flags[key], value] : [flags[key], value];
      } else {
        flags[key] = value;
      }
    } else {
      positional.push(argsArr[i]);
    }
  }
  return { flags, positional };
}

function flagValues(flags, key) {
  let value = flags[key];
  if (value == null || value === true) return [];
  return Array.isArray(value) ? value : [value];
}

function numberFlag(flags, key, fallback) {
  let value = flags[key];
  if (Array.isArray(value)) value = value.at(-1);
  let parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function printResolvedContextSummary(result) {
  console.log('Resolved context');
  console.log(`  Zones: ${result.zones?.join(', ') || 'none'}`);
  console.log(`  Tool profile: ${result.toolProfile || 'implementation'}`);

  console.log('  Active contexts:');
  for (let context of result.contexts || []) {
    let workspace = context.workspace ? ` workspace=${context.workspace}` : '';
    console.log(`    - ${context.id} scope=${context.scope}${workspace} path=${context.path}`);
  }
  if (!result.contexts?.length) console.log('    - none');

  console.log('  Skills:');
  for (let skill of result.skills || []) {
    let description = skill.description ? ` - ${skill.description}` : '';
    console.log(`    - ${skill.name} [${skill.category || 'uncategorized'}]${description}`);
  }
  if (!result.skills?.length) console.log('    - none');

  console.log('  Workflows:');
  for (let workflow of result.workflows || []) {
    let description = workflow.description ? ` - ${workflow.description}` : '';
    console.log(`    - ${workflow.id}${description}`);
  }
  if (!result.workflows?.length) console.log('    - none');
}

async function loadAgentPoolContextApi() {
  try {
    return await import('agent-pool-mcp/context.js');
  } catch {
    return import(pathToFileURL(resolve(__dirname, '../packages/agent-pool-mcp/context.js')).href);
  }
}


function printGatewayStatus(gateway = getAnthropicGatewayConfig()) {
  printGatewayView(gatewayView(gateway));
}

function gatewayBackendPort() {
  if (process.env.PORTAL_MCP_URL) return Number(resolveCliMcpEndpoint(process.env.PORTAL_MCP_URL).port) || null;
  return getBackendPort();
}

function reportGatewayChange(action, gateway) {
  if (action === 'enable') {
    console.log('Anthropic gateway enabled.');
    console.log('Set DEEPSEEK_API_KEY in the backend environment before sending model requests.');
  } else {
    console.log('Anthropic gateway disabled.');
  }
  printGatewayView(gateway);
}

async function runGatewayChange(action, provider) {
  try {
    await changeGateway(action, provider);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

async function changeGateway(action, provider) {
  let port = gatewayBackendPort();
  if (port) {
    let answer = await apiRequest('/api/settings/anthropic-gateway', 'POST', { action, provider }, { port });
    reportGatewayChange(action, answer.gateway);
    return;
  }
  if (process.env.AGENT_PORTAL_TASK_SECRET) {
    throw new Error('Refused: an agent run cannot change the Anthropic gateway without a running backend. Config unchanged.');
  }
  let next = updateAnthropicGatewayConfig(gatewayUpdater(action, provider));
  reportGatewayChange(action, gatewayView(next));
}

function printGatewayView(status) {
  console.log('Anthropic gateway config');
  console.log(`  Enabled:      ${status.enabled ? 'yes' : 'no'}`);
  console.log(`  Auth token:   ${status.authTokenConfigured ? 'configured' : 'missing'}`);
  console.log(`  Default:      ${status.defaultModel}`);
  console.log(`  Planner:      ${status.plannerModel}`);
  console.log('  Providers:');

  let entries = Object.entries(status.providers);
  if (entries.length === 0) {
    console.log('    none');
    return;
  }

  for (let [name, provider] of entries) {
    let apiKeyEnv = provider.apiKeyEnv || '(not configured)';
    let keyStatus = provider.inlineKey
      ? 'configured inline'
      : provider.apiKeyEnv && process.env[provider.apiKeyEnv]
        ? 'env present'
        : 'missing';
    console.log(`    - ${name}`);
    console.log(`      type:       ${provider.type || 'openai-compatible'}`);
    console.log(`      baseUrl:    ${provider.baseUrl || '(missing)'}`);
    console.log(`      apiKeyEnv:  ${apiKeyEnv} (${keyStatus})`);
    console.log(`      models:     ${(provider.models || []).join(', ') || '(none)'}`);
  }
}

function validateGatewayConfig(gateway = getAnthropicGatewayConfig()) {
  let issues = [];
  if (gateway.enabled !== true) issues.push('gateway is disabled');
  if (!gateway.authToken && !process.env.ANTHROPIC_GATEWAY_AUTH_TOKEN) issues.push('auth token is not configured');

  let providers = gateway.providers || {};
  if (Object.keys(providers).length === 0) issues.push('no providers configured');

  for (let [name, provider] of Object.entries(providers)) {
    if (!provider.baseUrl) issues.push(`${name}: baseUrl is missing`);
    if (provider.apiKey) {
      // Inline keys are allowed for local-only testing, but never printed.
    } else if (!provider.apiKeyEnv) {
      issues.push(`${name}: apiKeyEnv is missing`);
    } else if (!process.env[provider.apiKeyEnv]) {
      issues.push(`${name}: ${provider.apiKeyEnv} is not set`);
    }
    if (!Array.isArray(provider.models) || provider.models.length === 0) {
      issues.push(`${name}: models are missing`);
    }
  }

  return issues;
}

function httpJsonRequest(port, path, token = null) {
  return new Promise((resolvePromise, reject) => {
    let headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    let req = http.request(
      { hostname: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed = null;
          try { parsed = data ? JSON.parse(data) : null; }
          catch { /* keep raw body */ }

          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`${path} returned HTTP ${res.statusCode}: ${parsed?.error?.message || data}`));
            return;
          }

          resolvePromise(parsed);
        });
      }
    );

    req.on('error', reject);
    req.end();
  });
}

function mcpDirectUrl(entry) {
  if (!entry?.port) return null;
  return entry.mcpDirect || `http://127.0.0.1:${entry.port}/mcp`;
}

function uiUrl(entry) {
  if (!entry?.port) return null;
  return entry.webDirect || `http://127.0.0.1:${entry.port}/`;
}

function cleanupHubState() {
  let removedBackends = 0;
  for (let entry of listBackendEntries()) {
    if (entry.alive) continue;
    try {
      unlinkSync(entry.path);
      removedBackends += 1;
    } catch {
      // ignore cleanup errors
    }
  }

  let services = readServices();
  let portal = services['portal.local'];
  let removedRoutes = 0;
  if (portal?.routes) {
    for (let [route, entry] of Object.entries(portal.routes)) {
      if (isAlive(entry?.pid)) continue;
      delete portal.routes[route];
      removedRoutes += 1;
    }
    if (removedRoutes > 0) {
      writeFileSync(SERVICES_PATH, JSON.stringify(services, null, 2));
    }
  }

  return { removedBackends, removedRoutes };
}

function printHubRoutes() {
  let routes = listRouteEntries();
  if (routes.length === 0) {
    console.log('No portal.local routes registered.');
    return;
  }

  for (let route of routes) {
    console.log(`${route.route.padEnd(24)} ${route.alive ? 'alive' : 'dead '} pid=${route.pid || '-'} port=${route.port || '-'} ${route.projectPath || ''}`);
  }
}

function printHubStatus(projectRef = process.cwd(), { fallbackLatest = true } = {}) {
  let gatewayPid = 0;
  try {
    let raw = readFileSync(GATEWAY_PID_PATH, 'utf8').trim();
    gatewayPid = raw.startsWith('{') ? Number(JSON.parse(raw).pid || 0) : Number(raw);
  } catch {
    gatewayPid = 0;
  }
  let backends = listBackendEntries();
  let liveBackends = backends.filter(entry => entry.alive);
  let current = findWorkspaceBackend(projectRef, { fallbackLatest });

  console.log('Portal Hub');
  console.log(`  Gateway:       ${gatewayPid && isAlive(gatewayPid) ? `alive pid=${gatewayPid}` : 'not detected'}`);
  console.log(`  State dir:     ${LOCAL_GATEWAY_ROOT}`);
  console.log(`  Backends:      ${liveBackends.length} live / ${backends.length} registered`);
  console.log(`  Current UI:    ${current ? uiUrl(current) : '(no live backend)'}`);
  console.log(`  Current MCP:   ${current ? mcpDirectUrl(current) : '(no live backend)'}`);
  console.log('');
  printHubRoutes();
}

function probeMcpEndpoint(endpoint) {
  let url = new URL(endpoint);
  let payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 'portal-cli-doctor',
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-agent-portal-cli', version: pkg.version },
    },
  });

  return new Promise((resolvePromise, reject) => {
    let req = http.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.on('data', chunk => (data += chunk));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
            return;
          }
          try {
            resolvePromise(JSON.parse(data));
          } catch {
            resolvePromise({ raw: data });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function printHubDoctor(projectRef = process.cwd(), { fallbackLatest = true } = {}) {
  let current = findWorkspaceBackend(projectRef, { fallbackLatest });
  let deadBackends = listBackendEntries().filter(entry => !entry.alive);
  let deadRoutes = listRouteEntries().filter(entry => !entry.alive);

  console.log('Portal Hub doctor');
  console.log(`  Dead backend files: ${deadBackends.length}`);
  console.log(`  Dead routes:        ${deadRoutes.length}`);

  if (!current) {
    console.log('  MCP probe:          skipped, no live backend');
    process.exitCode = 1;
    return;
  }

  let endpoint = mcpDirectUrl(current);
  try {
    let res = await probeMcpEndpoint(endpoint);
    console.log(`  MCP endpoint:       ${endpoint}`);
    console.log(`  MCP initialize:     ${res?.result?.serverInfo?.name || 'ok'}`);
  } catch (err) {
    console.log(`  MCP endpoint:       ${endpoint}`);
    console.log(`  MCP initialize:     failed: ${err.message}`);
    process.exitCode = 1;
  }
}

function parseRunArgs(argsArr) {
  let flags = {};
  let promptParts = [];
  let promptStarted = false;
  let knownValueFlags = new Set(['model', 'provider', 'cwd', 'timeout']);

  for (let i = 0; i < argsArr.length; i++) {
    let arg = argsArr[i];

    if (arg === '--' && !promptStarted) {
      promptParts = argsArr.slice(i + 1);
      break;
    }

    let isKnownFlag = arg.startsWith('--') && (arg === '--sync' || knownValueFlags.has(arg.slice(2)));
    if (isKnownFlag && (!promptStarted || i === argsArr.length - 1 || argsArr[i + 1]?.startsWith('--'))) {
      let key = arg.slice(2);
      if (knownValueFlags.has(key) && i + 1 < argsArr.length && !argsArr[i + 1].startsWith('--')) {
        flags[key] = argsArr[++i];
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (isKnownFlag && promptStarted) {
      let key = arg.slice(2);
      if (knownValueFlags.has(key)) {
        flags[key] = argsArr[++i];
      } else {
        flags[key] = true;
      }
      continue;
    }

    promptStarted = true;
    promptParts.push(arg);
  }

  return { flags, prompt: promptParts.join(' ') };
}

async function apiRequest(path, method = 'GET', body = null, options = {}) {
  let port = null;
  if (options.port) {
    port = options.port;
  } else if (options.projectRef) {
    let backend = findWorkspaceBackend(options.projectRef, {
      fallbackLatest: options.fallbackLatest !== false,
    });
    port = backend?.port || null;
  } else {
    port = getBackendPort();
  }
  if (!port) {
    console.error('Backend not running. Start it with: npx mcp-agent-portal');
    process.exit(1);
  }

  let taskSecret = process.env.AGENT_PORTAL_TASK_SECRET;
  let headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  if (taskSecret) {
    headers['X-Agent-Portal-Task-Secret'] = taskSecret;
  } else {
    let toolToken = readLocalToolToken();
    if (toolToken) headers[TOOL_TOKEN_HEADER] = toolToken;
  }

  return new Promise((resolve, reject) => {
    let req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            reject(new Error(`Invalid JSON response: ${data}`));
            return;
          }
          if (res.statusCode >= 400) {
            reject(new Error(parsed?.error || `Portal refused the request (HTTP ${res.statusCode}).`));
            return;
          }
          resolve(parsed);
        });
      }
    );

    req.on('error', reject);
    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

const META_TOOLS = new Set(PORTAL_META_TOOLS.map(tool => tool.name));

// A refused or failed tool call is printed like any other result, but the command must not end as a success.
async function mcpCall(toolName, argsObj = {}, options = {}) {
  let result = await requestTool(toolName, argsObj, options);
  if (result?.isError) process.exitCode = 1;
  return result;
}

/** @param {string} taskId */
function readPortalTask(taskId) {
  return readTask(taskId, {
    callTool: mcpCall,
    readChat: id => apiRequest('/api/chats/get', 'POST', { id }, {
      port: resolveCliMcpEndpoint(process.env.PORTAL_MCP_URL)?.port,
    }),
  });
}

// Emulates an MCP Client connecting to the Multiplexer
async function requestTool(toolName, argsObj, options) {
  // An explicit project remains bound to its registry entry. Agent children use the
  // owning backend's endpoint and task identity when no project was specified.
  let taskSecret = process.env.AGENT_PORTAL_TASK_SECRET;
  let endpoint = resolveCliMcpEndpoint(process.env.PORTAL_MCP_URL);
  if (options.projectRef && endpoint) {
    let backend = findWorkspaceBackend(options.projectRef, { fallbackLatest: false });
    if (!backend || String(backend.port) !== endpoint.port) {
      throw new Error('The requested project does not match the agent Portal endpoint');
    }
  }
  if (taskSecret && !endpoint) {
    throw new Error('PORTAL_MCP_URL is required for an authenticated agent call');
  }
  if (endpoint) {
    if (!META_TOOLS.has(toolName)) {
      argsObj = { name: toolName, arguments: argsObj };
      toolName = 'call_tool';
    }
    return callCliMcpEndpoint(endpoint, toolName, argsObj, {
      version: pkg.version,
      taskSecret,
    });
  }
  let port;
  if (options.projectRef) {
    let backend = findWorkspaceBackend(options.projectRef, {
      fallbackLatest: options.fallbackLatest !== false,
    });
    port = backend?.port || null;
  } else {
    port = getBackendPort();
  }
  if (!port) {
    console.error('Backend not running. Start it with: npx mcp-agent-portal');
    process.exit(1);
  }

  // Auto-wrap non-meta tools in call_tool
  if (!META_TOOLS.has(toolName)) {
    argsObj = { name: toolName, arguments: argsObj };
    toolName = 'call_tool';
  }

  return new Promise((resolve, reject) => {
    let ws = new WebSocket(`ws://127.0.0.1:${port}/mcp-ws`);

    let settled = false;
    let fallbackTimer = null;

    function cleanup() {
      clearTimeout(timeout);
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    }

    function finish(fn, value) {
      if (settled) return;
      settled = true;
      cleanup();
      ws.close();
      fn(value);
    }

    // Auto-timeout after 30s
    let timeout = setTimeout(() => {
      finish(reject, new Error('MCP Call Timeout'));
    }, 30000);

    let initId = 'init-' + Math.random().toString(36).slice(2);
    let callId = 'call-' + Math.random().toString(36).slice(2);
    let toolSent = false;

    function sendToolCall() {
      if (toolSent) return;
      toolSent = true;
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: callId,
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: argsObj
        }
      }));
    }

    ws.on('open', () => {
      // 1. Send initialize
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mcp-agent-portal-cli', version: pkg.version }
        }
      }));
    });

    ws.on('message', (data) => {
      try {
        let msg = JSON.parse(data.toString());
        
        if (msg.id === initId) {
          // 2. Send initialized notification
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/initialized'
          }));

          // 3. Wait for multiplexer to rebuild index (it emits tools/list_changed after ~3s)
          // If we don't receive it in 3.5s, send anyway
          fallbackTimer = setTimeout(sendToolCall, 3500);

        } else if (msg.method === 'notifications/tools/list_changed') {
          // Got the rebuilt index notification, safe to send tool call now!
          if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          sendToolCall();
        } else if (msg.id === callId) {
          // 4. Handle result
          if (msg.error) {
            finish(reject, new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            finish(resolve, msg.result);
          }
        }
      } catch {
        // ignore parse errors or notifications
      }
    });

    ws.on('error', (err) => {
      finish(reject, err);
    });
  });
}

// ── CLI Commands ────────────────────────────────────────────────────

let CLI = {
  config: {
    desc: 'Generate MCP config for your IDE',
    handler() {
      let npxPath;
      try { npxPath = execSync('which npx', { encoding: 'utf-8' }).trim(); }
      catch { npxPath = 'npx'; }

      let nodePath;
      try { nodePath = execSync('which node', { encoding: 'utf-8' }).trim(); }
      catch { nodePath = ''; }

      let config = {
        mcpServers: {
          'agent-portal': {
            command: npxPath,
            args: ['-y', 'mcp-agent-portal'],
            env: nodePath
              ? { PATH: `${dirname(nodePath)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` }
              : {},
          },
        },
      };

      console.log('Add this to your MCP config:\n');
      console.log(JSON.stringify(config, null, 2));
    },
  },

  status: {
    desc: 'Show platform status and running servers',
    async handler() {
      try {
        let status = await apiRequest('/api/server-status');
        let instances = await apiRequest('/api/instances');

        printLogo();
        console.log(`  ${c.bold}mcp-agent-portal${c.reset} ${c.dim}v${pkg.version}${c.reset}`);
        console.log(`  Uptime:   ${status.uptime}s`);
        console.log(`  Agents:   ${status.agents}`);
        console.log(`  Servers:`);
        for (let inst of instances) {
          console.log(`    - ${inst.name.padEnd(20)} [pid: ${inst.pid}, port: ${inst.port}]`);
        }
        console.log(`\n  Web UI:   http://portal.local/\n`);
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
    },
  },

  context: {
    desc: 'Resolve metadata-first project context (usage: context resolve --task <text> [--agent <slug>] [--file <path>] [--json])',
    async handler() {
      let { flags, positional } = parseFlags(args);
      let subcmd = positional[0] || 'resolve';
      if (subcmd !== 'resolve') {
        console.error(`Unknown context command: ${subcmd}`);
        console.error('Usage: mcp-agent-portal context resolve --cwd . --task "..." --agent backend-engineer --file src/app.js --json');
        process.exit(1);
      }

      let task = flags.task || flags.prompt || positional.slice(1).join(' ');
      if (Array.isArray(task)) task = task.at(-1);
      let cwdFlag = Array.isArray(flags.cwd) ? flags.cwd.at(-1) : flags.cwd;
      let cwd = resolve(cwdFlag || process.cwd());
      let agentSlug = flags.agent || flags.agent_slug || flags['agent-slug'];
      if (Array.isArray(agentSlug)) agentSlug = agentSlug.at(-1);
      let mode = Array.isArray(flags.mode) ? flags.mode.at(-1) : flags.mode;
      let files = [
        ...flagValues(flags, 'file'),
        ...flagValues(flags, 'files'),
      ].map(file => String(file || '').trim()).filter(Boolean);

      let { resolveContext } = await loadAgentPoolContextApi();
      let result = resolveContext({
        cwd,
        task,
        agent_slug: agentSlug || undefined,
        files,
        mode: mode || 'plan',
        max_skills: numberFlag(flags, 'max-skills', 8),
        max_workflows: numberFlag(flags, 'max-workflows', 8),
      }, cwd);

      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printResolvedContextSummary(result);
      }
    },
  },

  gateway: {
    desc: 'Configure Anthropic/Claude gateway (usage: gateway status|enable|disable|test)',
    async handler() {
      let { flags, positional } = parseFlags(args);
      let subcmd = positional[0] || 'status';

      if (subcmd === 'status') {
        printGatewayStatus();
        return;
      }

      if (subcmd === 'enable') {
        let provider = flags.provider || positional[1] || 'deepseek';
        if (provider !== 'deepseek') {
          console.error(`Unsupported gateway provider: ${provider}`);
          console.error('Supported providers: deepseek');
          process.exit(1);
        }

        await runGatewayChange('enable', provider);
        return;
      }

      if (subcmd === 'disable') {
        await runGatewayChange('disable', 'deepseek');
        return;
      }

      if (subcmd === 'test') {
        let gateway = getAnthropicGatewayConfig();
        let port = getBackendPort();
        if (!port) {
          console.log('Backend not running; checked config and environment only.');
          let issues = validateGatewayConfig(gateway);
          if (issues.length) {
            console.log('Issues:');
            for (let issue of issues) console.log(`  - ${issue}`);
            process.exit(1);
          }
          console.log('Config looks valid. Start the portal backend to test /anthropic endpoints.');
          return;
        }

        try {
          let token = gateway.authToken || process.env.ANTHROPIC_GATEWAY_AUTH_TOKEN || null;
          let health = await httpJsonRequest(port, '/anthropic/health', token);
          let models = await httpJsonRequest(port, '/anthropic/v1/models', token);
          console.log(`Gateway backend: http://127.0.0.1:${port}`);
          console.log(`Health: ${health?.ok ? 'ok' : 'unknown'}`);
          console.log(`Providers: ${(health?.providers || []).join(', ') || '(none)'}`);
          console.log(`Models: ${(models?.data || []).map(model => model.id).join(', ') || '(none)'}`);
        } catch (err) {
          console.error('Gateway test failed:', err.message);
          process.exit(1);
        }
        return;
      }

      console.error(`Unknown gateway command: ${subcmd}`);
      console.error('Usage: mcp-agent-portal gateway status|enable|disable|test');
      process.exit(1);
    },
  },

  hub: {
    desc: 'Inspect local hub state (usage: hub status|routes|mcp-url|doctor|cleanup)',
    async handler() {
      let { flags, positional } = parseFlags(args);
      let subcmd = positional[0] || 'status';
      let projectRef = flags.project || process.cwd();
      let fallbackLatest = !flags.project;

      if (subcmd === 'status') {
        printHubStatus(projectRef, { fallbackLatest });
        return;
      }

      if (subcmd === 'routes') {
        printHubRoutes();
        return;
      }

      if (subcmd === 'mcp-url') {
        let current = findWorkspaceBackend(projectRef, { fallbackLatest });
        if (!current) {
          console.error('No live portal backend found for this project.');
          process.exit(1);
        }
        console.log(mcpDirectUrl(current));
        return;
      }

      if (subcmd === 'ui-url') {
        let current = findWorkspaceBackend(projectRef, { fallbackLatest });
        if (!current) {
          console.error('No live portal backend found for this project.');
          process.exit(1);
        }
        console.log(uiUrl(current));
        return;
      }

      if (subcmd === 'doctor') {
        await printHubDoctor(projectRef, { fallbackLatest });
        return;
      }

      if (subcmd === 'cleanup') {
        let res = cleanupHubState();
        console.log(`Removed ${res.removedBackends} dead backend file(s) and ${res.removedRoutes} dead route(s).`);
        return;
      }

      console.error(`Unknown hub command: ${subcmd}`);
      console.error('Usage: mcp-agent-portal hub status|routes|mcp-url|ui-url|doctor|cleanup');
      process.exit(1);
    },
  },

  restart: {
    desc: 'Restart the running portal backend',
    async handler() {
      let { flags } = parseFlags(args);
      let projectRef = flags.project || process.cwd();
      try {
        let res = await apiRequest('/api/restart', 'POST', {}, {
          projectRef,
          fallbackLatest: !flags.project,
        });
        console.log(res.message || 'Restarting portal backend...');
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
    },
  },

  stop: {
    desc: 'Stop the running portal backend',
    async handler() {
      let { flags } = parseFlags(args);
      let projectRef = flags.project || process.cwd();
      try {
        await apiRequest('/api/stop', 'POST', {}, {
          projectRef,
          fallbackLatest: !flags.project,
        });
        console.log('Stopping portal backend...');
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
    },
  },

  tools: {
    desc: 'List all available MCP tools',
    async handler() {
      let { positional } = parseFlags(args);
      let query = positional[0] || '';
      try {
        let res = await mcpCall('discover_tools', query ? { query } : {});
        console.log(res.content?.[0]?.text || JSON.stringify(res, null, 2));
      } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
      }
    }
  },

  tasks: {
    desc: 'List the latest tasks with their status',
    async handler() {
      try {
        let { text, error } = taskList(await mcpCall('get_development_map'));
        if (text) console.log(text);
        if (error) {
          console.error('Error:', error);
          process.exitCode = 1;
        }
      } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
      }
    }
  },

  task: {
    desc: 'Show the status and the answer of a task (usage: task <id>)',
    async handler() {
      let { positional } = parseFlags(args);
      let taskId = positional[0];
      if (!taskId) {
        console.error('Usage: mcp-agent-portal task <taskId>');
        process.exit(1);
      }
      try {
        let report = await readPortalTask(taskId);
        if (report.status) console.log(`[Task ${taskId}: ${report.status}]`);
        if (report.text) console.log(report.text);
        if (!taskSucceeded(report)) process.exitCode = 1;
      } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
      }
    }
  },

  cancel: {
    desc: 'Cancel a task (usage: cancel <id>)',
    async handler() {
      let { positional } = parseFlags(args);
      let taskId = positional[0];
      if (!taskId) {
        console.error('Usage: mcp-agent-portal cancel <taskId>');
        process.exit(1);
      }
      try {
        let res = await mcpCall('cancel_chat_task', { taskId });
        console.log(res.content?.[0]?.text || 'Cancelled');
      } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
      }
    }
  },

  finish: {
    desc: 'Finish a task lifecycle and clean child processes (usage: finish <id> [--remove])',
    async handler() {
      let { positional, flags } = parseFlags(args);
      let taskId = positional[0];
      if (!taskId) {
        console.error('Usage: mcp-agent-portal finish <taskId> [--remove]');
        process.exit(1);
      }
      try {
        let res = await mcpCall('finish_chat_task', {
          taskId,
          remove_from_memory: flags.remove === true,
        });
        console.log(res.content?.[0]?.text || 'Finished');
      } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
      }
    }
  },

  call: {
    desc: 'Call any MCP tool (usage: call <tool> [json_args] [--project <path|name>])',
    async handler() {
      let { flags, positional } = parseFlags(args);
      let toolName = positional[0];
      let jsonArgs = positional[1] || '{}';
      if (!toolName) {
        console.error('Usage: mcp-agent-portal call <toolName> [json_args] [--project <path|name>]');
        process.exit(1);
      }
      let parsedArgs;
      try {
        parsedArgs = JSON.parse(jsonArgs);
      } catch {
        console.error('Invalid JSON arguments');
        process.exit(1);
      }
      try {
        let res = await mcpCall(toolName, parsedArgs, {
          projectRef: flags.project,
          fallbackLatest: !flags.project,
        });
        // Special case for tools returning markdown text like discover_tools
        if (res.content?.[0]?.type === 'text' && res.content.length === 1) {
          console.log(res.content[0].text);
        } else {
          console.log(JSON.stringify(res, null, 2));
        }
      } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
      }
    }
  },

  memory: {
    desc: 'Persistent memory (usage: memory get <q> | memory set <k> <v>)',
    async handler() {
      let { positional } = parseFlags(args);
      let subcmd = positional[0];
      try {
        if (subcmd === 'get') {
          let res = await mcpCall('recall', { query: positional[1] || '' });
          console.log(res.content?.[0]?.text);
        } else if (subcmd === 'set') {
          let res = await mcpCall('remember', { key: positional[1], value: positional[2] });
          console.log(res.content?.[0]?.text);
        } else {
          console.error('Usage: mcp-agent-portal memory get <q> | memory set <k> <v>');
          process.exit(1);
        }
      } catch (err) {
        console.error('Error:', err.message);
        process.exit(1);
      }
    }
  },

  run: {
    desc: 'Run a task and stream output (usage: run "prompt" [--sync] [--model <m>] [--provider <p>] [--cwd <path>])',
    async handler() {
      let { flags, prompt } = parseRunArgs(args);

      if (!prompt) {
        console.error('Usage: mcp-agent-portal run "prompt text"');
        process.exit(1);
      }

      let port = getBackendPort();
      if (!port) {
        console.error('Backend not running. Start it with: npx mcp-agent-portal');
        process.exit(1);
      }

      let wsUrl = `ws://127.0.0.1:${port}/ws/chat`;
      let ws = new WebSocket(wsUrl);

      ws.on('open', () => {
        let payload = {
          jsonrpc: '2.0',
          method: 'chat.send',
          params: {
            prompt: prompt,
            model: flags.model,
            provider: flags.provider,
            cwd: flags.cwd || process.cwd()
          }
        };
        ws.send(JSON.stringify(payload));
      });

      let currentTask = null;

      async function reportEnd({ method, params }) {
        let reason = params.error || params.text;
        if (method === 'chat.error' && (reason || !currentTask)) {
          console.error(`\n[Task Failed: ${reason || 'unknown error'}]`);
          process.exit(1);
        }
        let report = currentTask ? await readPortalTask(currentTask) : { status: 'done', text: params.text || '' };
        if (method === 'chat.done' && taskSucceeded(report)) {
          console.log(`\n[Task Completed: ${currentTask}]\nResult: ${report.text}`);
          process.exit(0);
        }
        console.error(`\n[Task Failed: ${currentTask}, ${report.status ?? 'status unknown'}]\n${report.text}`);
        process.exit(1);
      }

      ws.on('message', async (data) => {
        try {
          let msg = JSON.parse(data.toString());
          if (msg.method === 'chat.delegated') {
            currentTask = msg.params.taskId;
            console.log(`[Task Started: ${currentTask}]`);
            let waiting = msg.params.text?.match(/^Waiting for capacity.*$/m)?.[0];
            if (waiting) console.log(waiting);
            if (!flags.sync) {
              // Background mode
              console.log(`Task is running in background. Use 'tasks' or 'task ${currentTask}' to check.`);
              ws.close();
              process.exit(0);
            }
          } else if (msg.method === 'chat.event') {
            let p = msg.params;
            if (p.event === 'stdout' && p.data) {
              process.stdout.write(p.data);
            } else if (p.event === 'tool_call') {
              console.log(`\n> tool ${p.data.tool}(${JSON.stringify(p.data.args)})`);
            } else if (p.event === 'error') {
              console.error(`\n> Error: ${p.data.message}`);
            }
          } else if (msg.method === 'chat.done' || msg.method === 'chat.error') {
            await reportEnd(msg);
          }
        } catch (e) {
          console.error('Error:', e.message);
          process.exit(1);
        }
      });

      ws.on('error', (err) => {
        console.error('WebSocket error:', err.message);
        process.exit(1);
      });

      ws.on('close', () => {
        if (flags.sync) {
          console.log('\n[Connection closed]');
          process.exit(1);
        }
      });
    }
  },

  help: {
    desc: 'Show this help',
    handler() {
      printHelp();
    },
  },
};

function printHelp() {
  printLogo();
  console.log(`${c.bold}mcp-agent-portal${c.reset} ${c.dim}v${pkg.version}${c.reset}

Usage:
  npx mcp-agent-portal                  Start MCP server and UI (daemon spawner)
  npx mcp-agent-portal <command>        Run CLI command against running portal

Commands:`);

  for (let [name, cmd] of Object.entries(CLI)) {
    console.log(`  ${name.padEnd(22)} ${cmd.desc}`);
  }

  console.log(`
Options for 'run':
  --sync                 Wait for task completion (stream output)
  --model <name>         Model to use
  --provider <name>      Provider to use (antigravity, codex, opencode)
  --cwd <path>           Working directory (default: current)

Options for 'gateway':
  status                 Show gateway config without secrets
  enable --provider deepseek
                         Enable DeepSeek gateway defaults
  disable                Disable the gateway
  test                   Probe running /anthropic endpoints or validate config

Options for 'context resolve':
  --cwd <path>           Project directory (default: current)
  --task <text>          Task or prompt to classify
  --agent <slug>         Agent role slug for context selection
  --file <path>          Focus file path; may be repeated
  --json                 Print the same JSON shape as MCP resolve_context

Options for 'hub':
  status                 Show local gateway, route, and backend state
  routes                 List portal.local routes
  mcp-url [--project <path|name>]
                         Print direct Streamable HTTP MCP URL
  ui-url [--project <path|name>]
                         Print direct web UI URL
  doctor                 Probe the current MCP endpoint
  cleanup                Remove dead backend files and stale routes

Options for 'finish':
  --remove               Delete the task entry from in-memory result storage after cleanup

Web Dashboard:
  http://portal.local/   Available while the server is running

Examples:
  npx mcp-agent-portal run "scan directory" --sync
  npx mcp-agent-portal hub mcp-url
  npx mcp-agent-portal hub doctor
  npx mcp-agent-portal gateway enable --provider deepseek
  npx mcp-agent-portal gateway test
  npx mcp-agent-portal context resolve --cwd . --task "debug Bybit realtime MCP tools" --agent backend-engineer --file src/exchanges/bybit-ws.js --json
  npx mcp-agent-portal tasks
  npx mcp-agent-portal finish <taskId>
  npx mcp-agent-portal call list_chats
`);
}

// ── Dispatch ────────────────────────────────────────────────────

if (command === '--help' || command === '-h') {
  printHelp();
} else if (command === '--version' || command === '-v') {
  console.log(pkg.version);
} else if (command && CLI[command]) {
  // An interrupted command is no success. The agent runtime this file imports answers both signals with exit code 0, so
  // these listeners come first.
  process.prependListener('SIGINT', () => process.exit(130));
  process.prependListener('SIGTERM', () => process.exit(143));
  CLI[command].handler();
} else if (command && !command.startsWith('--')) {
  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
} else {
  // No command or `--master`/`--connect` → start MCP server with restart wrapper
  let child;

  function startServer() {
    let fwdArgs = process.argv.slice(2);
    child = spawn('node', [scriptPath, ...fwdArgs], { stdio: 'inherit' });

    child.on('error', (err) => {
      console.error('Failed to start mcp-agent-portal:', err);
      process.exit(1);
    });

    child.on('exit', (code) => {
      if (code === 2) {
        console.log('Restarting mcp-agent-portal...');
        startServer();
      } else if (code !== 0 && code !== null) {
        process.exit(code);
      } else {
        process.exit(0);
      }
    });
  }

  startServer();

  process.on('SIGINT', () => {
    if (child) child.kill('SIGINT');
    process.exit(0);
  });
}
