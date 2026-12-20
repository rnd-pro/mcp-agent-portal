/**
 * Integration test: the browser-facing tool and file surface of a real portal server with the bundled Project
 * Graph server running. Write tools, paths outside the registered project roots and the IDE tool channel are
 * refused for browser callers; the read calls the Portal UI makes still answer.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const TEST_ENV_KEYS = [
  'PORTAL_LOCAL_GATEWAY_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_CHATS_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_STATE_PATH',
  'PORTAL_WAL_PATH',
];
const SOURCE = 'export function alpha() {\n  return 1;\n}\n\nexport function beta() {\n  return alpha();\n}\n';
const INSPECTOR = 'http://localhost:6274';

let stateDir;
let originalEnv;
let server;
let proxyManager;
let stateGraphModule;
let port;
let projectRoot;
let secondProject;
let outside;

/**
 * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: unknown }} options
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, text: string, json: any }>}
 */
function send({ method = 'GET', path: target, headers = {}, body }) {
  let payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: target,
      headers: {
        host: `127.0.0.1:${port}`,
        ...(payload === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        }),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json,
        });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

let ownPage = () => ({
  origin: `http://127.0.0.1:${port}`,
  'sec-fetch-site': 'same-origin',
});

/**
 * @param {string} name
 * @param {object} args
 * @param {string} [serverName]
 */
let mcpCall = (name, args, serverName = 'project-graph') => send({
  method: 'POST',
  path: '/api/mcp-call',
  headers: ownPage(),
  body: {
    serverName,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
    },
  },
});

/** @param {any} result */
function toolText(result) {
  return String(result?.content?.[0]?.text ?? result?.result?.content?.[0]?.text ?? '');
}

/**
 * @param {Record<string, string>} headers
 * @param {string} target
 */
function openSocket(headers, target) {
  return new Promise((resolve) => {
    let ws = new WebSocket(`ws://127.0.0.1:${port}${target}`, { headers });
    let timer = setTimeout(() => {
      ws.terminate();
      resolve('timeout');
    }, 3000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      resolve('open');
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      resolve(`refused ${res.statusCode}`);
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      resolve(`error ${error.message}`);
    });
  });
}

async function waitForProjectGraph() {
  let deadline = Date.now() + 45_000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      let listed = await proxyManager.requestFromChild('project-graph', 'tools/list', {}, 5_000);
      if (listed?.tools?.length) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Project Graph did not start: ${lastError?.message}`);
}

/**
 * A browser-origin MCP session on /mcp, as an MCP inspector page opens it.
 * @returns {Promise<(name: string, args: object) => Promise<any>>}
 */
async function inspectorSession() {
  let headers = {
    origin: INSPECTOR,
    'sec-fetch-site': 'same-site',
    accept: 'application/json, text/event-stream',
  };
  let init = await send({
    method: 'POST',
    path: '/mcp',
    headers,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: {
          name: 'browser-surface-test',
          version: '1',
        },
      },
    },
  });
  assert.equal(init.status, 200);
  let sessionId = init.headers['mcp-session-id'];
  assert.ok(sessionId, 'the endpoint opens a session');
  let id = 1;
  return async (name, args) => {
    id += 1;
    let res = await send({
      method: 'POST',
      path: '/mcp',
      headers: {
        ...headers,
        'mcp-session-id': String(sessionId),
      },
      body: {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
        },
      },
    });
    assert.equal(res.status, 200);
    let message = res.json ?? JSON.parse(res.text.split('\n').find((line) => line.startsWith('data:')).slice(5));
    return message.result;
  };
}

before(async () => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-portal-browser-surface-')));
  originalEnv = Object.fromEntries(TEST_ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.PORTAL_LOCAL_GATEWAY_DIR = path.join(stateDir, 'local-gateway');
  process.env.PORTAL_CONFIG_PATH = path.join(stateDir, 'agent-portal.json');
  process.env.PORTAL_CHATS_DIR = path.join(stateDir, 'agent-portal-chats');
  process.env.PORTAL_STATE_DIR = stateDir;
  process.env.PORTAL_STATE_PATH = path.join(stateDir, 'agent-portal-state.json');
  process.env.PORTAL_WAL_PATH = path.join(stateDir, 'agent-portal.wal');
  projectRoot = path.join(stateDir, 'project');
  secondProject = path.join(stateDir, 'second-project');
  outside = path.join(stateDir, 'outside');
  fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(secondProject, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'src', 'alpha.js'), SOURCE);
  fs.writeFileSync(path.join(secondProject, 'src', 'quotes.js'), 'export let text = "double";\n');
  fs.writeFileSync(path.join(outside, 'secret.js'), 'export let secret = "outside-marker";\n');
  execFileSync('git', ['init', '-q'], { cwd: projectRoot });
  fs.symlinkSync(outside, path.join(projectRoot, 'link-out'));
  let { startWebServer } = await import('../../src/node/server/web-server.js');
  stateGraphModule = await import('../../src/node/state-graph.js');
  ({ server, proxyManager } = startWebServer(projectRoot));
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  port = server.address().port;
  proxyManager.spawnServer('project-graph');
  await waitForProjectGraph();
});

after(async () => {
  proxyManager?.stopAll();
  if (server?.listening) {
    let closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
  let sg = stateGraphModule?.getStateGraph();
  if (sg) {
    await sg.flushChatWrites();
    sg.flush();
  }
  for (let key of TEST_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  fs.rmSync(stateDir, {
    recursive: true,
    force: true,
  });
});

describe('browser surface of the MCP proxy, files and lint', () => {
  it('refuses a Project Graph write tool through the MCP proxy while its read tools answer', async () => {
    let write = await mcpCall('compact', {
      action: 'edit',
      path: path.join(projectRoot, 'src', 'alpha.js'),
      symbol: 'alpha',
      code: 'export function alpha() { return 2; }',
    });
    assert.equal(write.status, 403);
    assert.match(write.json.error, /compact\.edit is not available to the browser/);
    assert.equal(fs.readFileSync(path.join(projectRoot, 'src', 'alpha.js'), 'utf8'), SOURCE, 'the file is unchanged');

    let usages = await mcpCall('navigate', {
      action: 'usages',
      symbol: 'alpha',
      path: projectRoot,
    });
    assert.equal(usages.status, 200);
    assert.match(toolText(usages.json), /alpha\.js/);

    let file = await mcpCall('compact', {
      action: 'compact_file',
      path: path.join(projectRoot, 'src', 'alpha.js'),
      beautify: true,
    });
    assert.equal(file.status, 200);
    assert.match(toolText(file.json), /alpha/);

    let listed = await send({
      method: 'POST',
      path: '/api/mcp-call',
      headers: ownPage(),
      body: {
        serverName: 'project-graph',
        method: 'tools/list',
      },
    });
    assert.equal(listed.status, 200);
    assert.ok(listed.json.tools.some((tool) => tool.name === 'compact'));
  });

  it('refuses tool paths outside the registered project roots', async () => {
    for (let requested of [
      outside,
      path.join(outside, 'secret.js'),
      path.join(projectRoot, 'link-out', 'secret.js'),
      path.join(projectRoot, '..', 'outside', 'secret.js'),
      `${projectRoot}/%2e%2e/outside/secret.js`,
    ]) {
      let res = await mcpCall('compact', {
        action: 'compact_file',
        path: requested,
      });
      assert.equal(res.status, 403, requested);
      assert.ok(!res.text.includes('outside-marker'), requested);
    }
  });

  it('lints a file of a second registered project and refuses a file outside every root', async () => {
    let opened = await send({
      method: 'POST',
      path: '/api/projects/open',
      headers: ownPage(),
      body: {
        name: 'second-project',
        path: secondProject,
      },
    });
    assert.equal(opened.status, 200);

    let lint = await send({
      method: 'POST',
      path: '/api/lint-file',
      headers: ownPage(),
      body: {
        filePath: path.join(secondProject, 'src', 'quotes.js'),
      },
    });
    assert.equal(lint.status, 200);
    assert.equal(lint.json[0].error, undefined, lint.json[0].error);
    assert.deepEqual(lint.json[0].messages.map((message) => message.ruleId), ['quotes']);

    for (let filePath of [
      path.join(outside, 'secret.js'),
      path.join(projectRoot, 'link-out', 'secret.js'),
      '../outside/secret.js',
    ]) {
      let refused = await send({
        method: 'POST',
        path: '/api/lint-file',
        headers: ownPage(),
        body: { filePath },
      });
      assert.equal(refused.status, 403, filePath);
    }
  });

  it('limits browser-origin MCP sessions to the browser allow-list', async () => {
    let call = await inspectorSession();
    let write = await call('compact', {
      action: 'edit',
      path: path.join(projectRoot, 'src', 'alpha.js'),
      symbol: 'alpha',
      code: 'export function alpha() { return 3; }',
    });
    assert.equal(write.isError, true);
    assert.match(toolText(write), /Refused: action compact\.edit/);
    let nested = await call('call_tool', {
      name: 'compact',
      arguments: {
        action: 'edit',
        path: path.join(projectRoot, 'src', 'alpha.js'),
        symbol: 'alpha',
        code: 'export function alpha() { return 4; }',
      },
    });
    assert.match(toolText(nested), /Refused: action compact\.edit/);
    let chat = await call('create_chat', { name: 'from-a-page' });
    assert.match(toolText(chat), /Refused: tool create_chat/);
    assert.equal(fs.readFileSync(path.join(projectRoot, 'src', 'alpha.js'), 'utf8'), SOURCE, 'the file is unchanged');

    let read = await call('navigate', {
      action: 'usages',
      symbol: 'beta',
      path: projectRoot,
    });
    assert.notEqual(read.isError, true, toolText(read));
  });

  it('keeps the IDE tool channels away from browser pages and forwards only reads to its own backends', async () => {
    assert.equal(await openSocket(ownPage(), '/mcp-ws'), 'refused 403');
    assert.equal(await openSocket(ownPage(), '/ws/client'), 'refused 403');
    assert.equal(await openSocket({}, '/mcp-ws'), 'open');

    let forwardedWrite = await send({
      method: 'POST',
      path: '/api/unrouted-backend-write',
      headers: ownPage(),
      body: {},
    });
    assert.equal(forwardedWrite.status, 405);

    // A Project Graph backend that another portal instance started for another checkout.
    let foreign = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ marker: 'foreign-backend-marker' }));
    });
    await new Promise((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    let backendsDir = path.join(process.env.PORTAL_LOCAL_GATEWAY_DIR, 'backends');
    fs.mkdirSync(backendsDir, { recursive: true });
    fs.writeFileSync(path.join(backendsDir, 'other.json'), JSON.stringify({
      name: 'project-graph-mcp',
      project: '/elsewhere/other-checkout/tmp',
      pid: process.pid,
      port: foreign.address().port,
    }));
    try {
      let read = await send({ path: '/api/raw-file?path=/etc/hosts' });
      assert.equal(read.status, 404);
      assert.ok(!read.text.includes('foreign-backend-marker'));
    } finally {
      await new Promise((resolve) => foreign.close(resolve));
    }
  });

  it('shows an untracked link to outside the project as a link, never its target content', async () => {
    fs.symlinkSync(path.join(outside, 'secret.js'), path.join(projectRoot, 'leak.js'));
    let diff = await send({
      path: '/api/git/diff?path=leak.js&area=untracked',
    });
    assert.equal(diff.status, 200, diff.text);
    assert.match(diff.json.patch, /new file mode 120000/);
    assert.ok(!diff.text.includes('outside-marker'), diff.text);
  });
});
