// Every way to start the backend starts the runtime snapshot's sampler once, and a sampler that fails to stop does not
// keep the port file of an ended backend. Each process runs in its own isolated home on a free port, without child
// servers or the local gateway.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runtimeSnapshot } from '../../src/node/runtime-snapshot/index.js';
import { PARENT_PID_ENV } from '../../src/node/server/desktop-service.js';
import { startWebServer } from '../../src/node/server/web-server.js';

let url = file => new URL(`../../${file}`, import.meta.url).href;

const PROBE = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtimeSnapshot } from '${url('src/node/runtime-snapshot/index.js')}';
import { MCPProxyManager } from '${url('src/node/proxy/mcp-proxy.js')}';
MCPProxyManager.prototype.startAllServers = () => {};
let started = false;
runtimeSnapshot.start = () => { started = true; };
runtimeSnapshot.stop = () => { throw new Error('damaged sampler'); };
let portFile = path.join(os.homedir(), '.local-gateway', 'backends', 'portal.json');
let timer = setInterval(() => {
  if (!fs.existsSync(portFile)) return;
  clearInterval(timer);
  process.on('exit', () => fs.writeSync(1, JSON.stringify({ started, portFileLeft: fs.existsSync(portFile) })));
  process.kill(process.pid, 'SIGTERM');
}, 20);
`;

// The sampler and its worker are real here; the process ends itself after the first reading or the wait for it.
const READING_PROBE = `
import fs from 'node:fs';
import { runtimeSnapshot } from '${url('src/node/runtime-snapshot/index.js')}';
import { MCPProxyManager } from '${url('src/node/proxy/mcp-proxy.js')}';
MCPProxyManager.prototype.startAllServers = () => {};
let { start, stop } = runtimeSnapshot;
let starts = 0;
let stopped = false;
runtimeSnapshot.start = () => { starts += 1; start(); };
runtimeSnapshot.stop = () => { stopped = true; stop(); };
let until = Date.now() + 10_000;
let timer = setInterval(() => {
  let reading = runtimeSnapshot.current().memory.totalMb.value > 0;
  if (!reading && Date.now() < until) return;
  clearInterval(timer);
  process.on('exit', () => fs.writeSync(2, JSON.stringify({ starts, reading, stopped })));
  process.kill(process.pid, 'SIGTERM');
}, 50);
`;

/**
 * @param {string} probe a module that runs before the entry point
 * @param {string[]} entry
 * @param {Record<string, string>} [env] set after the isolated home, which clears the variables of a running Portal
 * @returns {Promise<string>} what the process printed
 */
async function run(probe, [file, ...args], env = {}) {
  let child = spawn(process.execPath, [
    '--import',
    url('test/setup/isolated-home.js'),
    '--import',
    `data:text/javascript,${encodeURIComponent(`${probe}\nObject.assign(process.env, ${JSON.stringify(env)});`)}`,
    fileURLToPath(url(file)),
    ...args,
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      [PARENT_PID_ENV]: undefined,
    },
  });
  let output = '';
  for (let stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  await once(child, 'close');
  return output;
}

test('the backend starts the sampler and removes its port file when the sampler fails to stop', async () => {
  let output = await run(PROBE, ['src/node/server/backend.js']);
  assert.match(output, /\{"started":true,"portFileLeft":false\}/);
});

for (let [name, entry, env] of [
  ['backend.js', ['src/node/server/backend.js'], {}],
  ['index.js --web', ['index.js', '--web'], {}],
  ['index.js under a desktop shell', ['index.js'], { [PARENT_PID_ENV]: String(process.pid) }],
]) {
  test(`a reading of the computer arrives after the start of ${name}`, async () => {
    let output = await run(READING_PROBE, entry, env);
    assert.match(output, /\{"starts":1,"reading":true,"stopped":true\}/);
  });
}

test('a held desktop trial starts the sampler only after its hold ends', async (t) => {
  let start = t.mock.method(runtimeSnapshot, 'start', () => {});
  let desktopTrial = { port: 0, held: true };
  let { server, proxyManager, startBackgroundServices } = startWebServer(process.cwd(), { desktopTrial });
  t.after(() => {
    proxyManager.stopAll();
    server.close();
  });
  await once(server, 'listening');
  startBackgroundServices();
  assert.equal(start.mock.callCount(), 0);
  desktopTrial.held = false;
  startBackgroundServices();
  startBackgroundServices();
  assert.equal(start.mock.callCount(), 1);
});
