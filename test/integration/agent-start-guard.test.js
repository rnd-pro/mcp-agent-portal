/**
 * Integration test: an agent run may not start or replace the Portal backend. Real child processes: a backend A
 * started without a secret, then every start path with a task secret in its environment. Each refusal exits or
 * throws before any generation, state, lock or port file is touched, and A keeps answering and owning the state.
 * Children get a clean environment and a free port; every child is stopped by its recorded pid in after().
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readGeneration } from '../../src/node/runtime-continuity/generation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = path.join(ROOT, 'bin', 'mcp-agent-portal.js');
const SECRET = 'agent-start-secret-value-7741';
const REFUSAL = /may not start or replace the Portal backend/;

const livePids = new Set();
let tmp;
let home;
let stateDir;
let gatewayDir;
let backend;
let backendPort;
let fakePort;
let fakeServer;
let ensureScript;

function cleanEnv(extra = {}) {
  let env = {};
  for (let [key, value] of Object.entries(process.env)) {
    if (key.startsWith('PORTAL_') || key === 'AGENT_PORTAL_PORT' || key === 'AGENT_PORTAL_TASK_SECRET') continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: home,
    PORTAL_STATE_DIR: stateDir,
    PORTAL_CONFIG_PATH: path.join(stateDir, 'agent-portal.json'),
    PORTAL_LOCAL_GATEWAY_DIR: gatewayDir,
    PORTAL_LOCAL_GATEWAY: 'off',
    ...extra,
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    let probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      let port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function run(args, env, { cwd = ROOT } = {}) {
  return new Promise((resolve, reject) => {
    let child = spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    livePids.add(child.pid);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    let timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.stdin.end();
    child.on('error', reject);
    child.on('exit', code => {
      clearTimeout(timer);
      livePids.delete(child.pid);
      resolve({ code, stdout, stderr });
    });
  });
}

function httpStatus(port, pathname) {
  return new Promise(resolve => {
    let req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 3000 }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(check, timeoutMs, label) {
  let start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function dummyChild() {
  let child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  livePids.add(child.pid);
  return child;
}

function snapshotDir(dir) {
  return fs.readdirSync(dir).sort();
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-start-guard-'));
  home = path.join(tmp, 'home');
  stateDir = path.join(tmp, 'state');
  gatewayDir = path.join(tmp, 'gateway');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(gatewayDir, 'backends'), { recursive: true });
  ensureScript = path.join(tmp, 'ensure.mjs');
  fs.writeFileSync(ensureScript, `
import { ensureBackend } from ${JSON.stringify(path.join(ROOT, 'src/node/server/backend-lifecycle.js'))};
try {
  console.log(JSON.stringify({ port: await ensureBackend(process.argv[2]) }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
}
`);
  backendPort = await freePort();
  backend = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: cleanEnv({ PORTAL_DESKTOP_MANAGED: '1', AGENT_PORTAL_PORT: String(backendPort) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  livePids.add(backend.pid);
  await waitFor(async () => await httpStatus(backendPort, '/api/health') === 200, 90000, 'backend A');
});

after(async () => {
  if (fakeServer) await new Promise(resolve => fakeServer.close(resolve));
  for (let pid of [...livePids]) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }
    await sleep(500);
    if (processAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch { /* already gone */ }
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the backend start paths refuse an agent run before they touch state', () => {
  it('starts backend A without a secret, with the local tool token created 0600', async () => {
    assert.equal(await httpStatus(backendPort, '/api/health'), 200);
    let tokenFile = path.join(stateDir, 'local-tool-token');
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(processAlive(backend.pid), true);
  });

  it('refuses the MCP client start (bin) with exit 1; backend A stays alive and its generation is unchanged', async () => {
    let generationBefore = JSON.stringify(readGeneration(stateDir));
    let result = await run([BIN], cleanEnv({ PORTAL_DESKTOP_MANAGED: '1', AGENT_PORTAL_TASK_SECRET: SECRET }));
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, REFUSAL);
    assert.equal(`${result.stdout}${result.stderr}`.includes(SECRET), false);
    assert.equal(processAlive(backend.pid), true);
    assert.equal(await httpStatus(backendPort, '/api/health'), 200);
    assert.equal(JSON.stringify(readGeneration(stateDir)), generationBefore);
    assert.equal(fs.existsSync(path.join(gatewayDir, 'backends', 'portal.json')), false);
    let ideClient = await run([BIN], cleanEnv({ AGENT_PORTAL_TASK_SECRET: SECRET }));
    assert.equal(ideClient.code, 1, ideClient.stderr);
    assert.match(ideClient.stderr, REFUSAL);
    assert.equal(`${ideClient.stdout}${ideClient.stderr}`.includes(SECRET), false);
    assert.equal(processAlive(backend.pid), true);
    assert.equal(JSON.stringify(readGeneration(stateDir)), generationBefore);
  });

  it('refuses node index.js --web and node src/node/server/backend.js with exit 1 and no state change', async () => {
    let generationBefore = JSON.stringify(readGeneration(stateDir));
    let web = await run(['index.js', '--web'], cleanEnv({ AGENT_PORTAL_TASK_SECRET: SECRET, AGENT_PORTAL_PORT: String(await freePort()) }));
    assert.equal(web.code, 1, web.stderr);
    assert.match(web.stderr, REFUSAL);
    let direct = await run(['src/node/server/backend.js', tmp], cleanEnv({ AGENT_PORTAL_TASK_SECRET: SECRET, AGENT_PORTAL_PORT: String(await freePort()) }));
    assert.equal(direct.code, 1, direct.stderr);
    assert.match(direct.stderr, REFUSAL);
    assert.equal(`${web.stdout}${web.stderr}${direct.stdout}${direct.stderr}`.includes(SECRET), false);
    assert.equal(processAlive(backend.pid), true);
    assert.equal(await httpStatus(backendPort, '/api/health'), 200);
    assert.equal(JSON.stringify(readGeneration(stateDir)), generationBefore);
  });

  it('refuses ensureBackend for a healthy backend of another version, leaving the registered process and port file as they were', async () => {
    fakeServer = http.createServer((req, res) => res.end('ok'));
    await new Promise(resolve => fakeServer.listen(0, '127.0.0.1', resolve));
    fakePort = fakeServer.address().port;
    let registered = dummyChild();
    let backendsDir = path.join(gatewayDir, 'backends');
    fs.mkdirSync(backendsDir, { recursive: true });
    let portFile = path.join(backendsDir, 'portal.json');
    fs.writeFileSync(portFile, JSON.stringify({
      port: fakePort,
      pid: registered.pid,
      version: '0.0.1',
      project: tmp,
      startedAt: Date.now(),
    }));
    let before = fs.readFileSync(portFile, 'utf8');
    let result = await run([ensureScript, tmp], cleanEnv({ AGENT_PORTAL_TASK_SECRET: SECRET }));
    let answer = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.match(answer.error, REFUSAL);
    assert.equal(processAlive(registered.pid), true);
    assert.equal(fs.readFileSync(portFile, 'utf8'), before);
    assert.equal(answer.error.includes(SECRET), false);
    await new Promise(resolve => fakeServer.close(resolve));
    fakeServer = null;
    try {
      registered.kill('SIGKILL');
    } catch { /* already gone */ }
    fs.rmSync(portFile);
  });

  it('refuses ensureBackend with no backend registered and spawns nothing', async () => {
    let before = snapshotDir(gatewayDir);
    let result = await run([ensureScript, tmp], cleanEnv({ AGENT_PORTAL_TASK_SECRET: SECRET }));
    let answer = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.match(answer.error, REFUSAL);
    assert.deepEqual(snapshotDir(gatewayDir), before);
  });

  it('refuses the activator and the desktop helper with exit 1 and leaves an empty state directory empty', async () => {
    let emptyDir = path.join(tmp, 'empty-state');
    fs.mkdirSync(emptyDir);
    let activator = await run([path.join(ROOT, 'src/node/runtime-continuity/activator.js'), '--state-dir', emptyDir, '--rollback'],
      cleanEnv({ AGENT_PORTAL_TASK_SECRET: SECRET }));
    assert.equal(activator.code, 1, activator.stderr);
    assert.match(activator.stderr, REFUSAL);
    let helper = await run([path.join(ROOT, 'src/node/runtime-continuity/desktop-helper.js'), emptyDir, 'run'],
      cleanEnv({ AGENT_PORTAL_TASK_SECRET: SECRET }));
    assert.equal(helper.code, 1, helper.stderr);
    assert.match(helper.stderr, REFUSAL);
    assert.deepEqual(snapshotDir(emptyDir), []);
  });
});
