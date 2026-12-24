// The backend process starts the runtime snapshot's sampler, and a sampler that fails to stop does not keep the port
// file of an ended backend. The process runs in its own isolated home, without child servers or the local gateway.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('the backend starts the sampler and removes its port file when the sampler fails to stop', async () => {
  let child = spawn(process.execPath, [
    '--import',
    url('test/setup/isolated-home.js'),
    '--import',
    `data:text/javascript,${encodeURIComponent(PROBE)}`,
    fileURLToPath(url('src/node/server/backend.js')),
  ], {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  await once(child, 'close');
  assert.deepEqual(JSON.parse(output.slice(output.lastIndexOf('{"started"'))), { started: true, portFileLeft: false });
});
