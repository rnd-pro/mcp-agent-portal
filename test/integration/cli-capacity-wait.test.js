/**
 * Integration test: a task that waits for capacity, seen from the command line. The wait is certain on every computer:
 * the backend takes a task to need more memory than any computer has.
 */
import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { CLI_PATH, startBackendProcess, waitFor } from './support/backend-process.js';

/** @type {Awaited<ReturnType<typeof startBackendProcess>>} */
let backend;

before(async () => {
  backend = await startBackendProcess({
    env: {
      AGENT_PORTAL_MEMORY_ROOT: fileURLToPath(new URL('../unit/fixtures/team-memory', import.meta.url)),
      AGENT_POOL_ADMISSION: 'on',
      AGENT_POOL_ESTIMATED_TASK_MEMORY_MB: '1000000000',
    },
  });
  backend.registerForCli();
});

after(() => backend?.stop());

it('run --sync says that the task waits for capacity, and is no success when it is stopped', async () => {
  let child = spawn(process.execPath, [CLI_PATH, 'run', 'wait', '--provider', 'mock', '--sync'], {
    cwd: backend.project,
    env: backend.env,
  });
  let stdout = '';
  child.stdout.on('data', chunk => stdout += chunk);
  let closed = once(child, 'close');
  try {
    await waitFor(() => /^Waiting for capacity, .*Host is constrained \(memory: /m.test(stdout), 15_000, 'the reason of the wait');
    assert.equal(child.exitCode, null);
  } finally {
    child.kill('SIGTERM');
  }
  let [code] = await closed;
  assert.equal(code, 143);
  assert.doesNotMatch(stdout, /Task Completed/);
});
