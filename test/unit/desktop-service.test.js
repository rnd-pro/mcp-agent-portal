import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const MODULE = fileURLToPath(new URL('../../src/node/server/desktop-service.js', import.meta.url));

/** A stand-in backend: claims stdout, logs, reports a port and exits when the watched shell is gone. */
const BACKEND = `
let { claimStdoutForEndpoint, supervisorPid, watchSupervisor } = await import(${JSON.stringify(MODULE)});
let report = claimStdoutForEndpoint();
console.log('a log line before the endpoint');
process.stdout.write('a library writing to stdout\\n');
report(4321);
watchSupervisor({ pid: supervisorPid(), intervalMs: 50, onGone: () => { console.error('shell gone'); process.exit(0); } });
setInterval(() => {}, 1000);
`;

describe('desktop service contract', () => {
  it('reports the endpoint as the only stdout line and stops when the shell is gone', async () => {
    let shell = spawn('sleep', ['0.5']);
    let backend = spawn(process.execPath, ['--input-type=module', '-e', BACKEND], {
      env: {
        ...process.env,
        SYMBIOTE_DESKTOP_PARENT_PID: String(shell.pid),
      },
    });
    let stdout = '';
    let stderr = '';
    backend.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    backend.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    let [code] = await once(backend, 'exit');
    assert.equal(code, 0);
    assert.deepEqual(stdout.trim().split('\n').map((line) => JSON.parse(line)), [
      {
        url: 'http://127.0.0.1:4321/',
      },
    ]);
    assert.match(stderr, /a log line before the endpoint/);
    assert.match(stderr, /a library writing to stdout/);
    assert.match(stderr, /shell gone/);
  });

  it('is not supervised without a shell pid', async () => {
    let { supervisorPid } = await import(MODULE);
    assert.equal(supervisorPid({}), null);
    assert.equal(supervisorPid({
      SYMBIOTE_DESKTOP_PARENT_PID: 'x',
    }), null);
    assert.equal(supervisorPid({
      SYMBIOTE_DESKTOP_PARENT_PID: '42',
    }), 42);
  });
});
