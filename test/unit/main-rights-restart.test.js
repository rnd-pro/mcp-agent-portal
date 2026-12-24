import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRightsHarness } from './fixtures/main-rights.js';
import { createOperationRoutes } from '../../src/node/server/routes/operation-routes.js';
import { scheduleBackendRestart } from '../../src/node/server/restart-backend.js';

const RESTART = Object.freeze({ right: 'restart' });

let harness;
let restarts;
let port;

beforeEach(() => {
  restarts = [];
  port = 4321;
  harness = createRightsHarness({
    portalPort: () => port,
    restart: (onError) => {
      restarts.push({ onError, rows: harness.rowKeys() });
    },
  });
});

afterEach(async () => {
  mock.timers.reset();
  await harness.close();
});

describe('restart right', () => {
  it('previews the runs it interrupts and states that there is no undo', async () => {
    let commitRun = (id, status) => harness.sg.commit([{ op: 'set', path: `workflowRuns/${id}`, value: { id, status } }], 'test');
    commitRun('run-1', 'running');
    commitRun('run-2', 'completed');
    let preview = await harness.call({ action: 'preview', ...RESTART });
    assert.deepEqual([preview.ok, preview.undo, preview.interruptedRuns], [true, 'none', 1]);
    assert.match(preview.undoNote, /no undo/);
    assert.equal(restarts.length, 0);
  });

  it('journals before it restarts, once per preview, and refuses the undo', async () => {
    let applied = await harness.applied(RESTART);
    assert.equal(applied.ok, true);
    assert.deepEqual(restarts.map(call => call.rows), [['main_right.preview:accepted', 'main_right.apply:accepted']]);
    assert.equal((await harness.undo(applied.recordId)).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'no_undo');
  });

  it('records a restart that fails after the answer', async () => {
    let { recordId } = await harness.applied(RESTART);
    restarts[0].onError(new Error('spawn failed'));
    assert.equal(harness.rowKeys().at(-1), 'main_right.apply:failed');
    let { history } = await harness.call({ action: 'list' });
    assert.equal(history.find(entry => entry.id === recordId).failed, true);
  });

  it('refuses arguments and a process that is not the listening backend', async () => {
    assert.equal((await harness.call({ action: 'preview', ...RESTART, projectRoot: '/x' })).ok, false);
    port = null;
    assert.equal((await harness.call({ action: 'preview', ...RESTART })).ok, false);
    assert.equal(restarts.length, 0);
  });
});

describe('the restart shared with the owner route', () => {
  it('starts the backend script on the same port and then exits', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-backend-'));
    let previous = process.env.PORTAL_LOCAL_GATEWAY_DIR;
    process.env.PORTAL_LOCAL_GATEWAY_DIR = dir;
    try {
      let calls = [];
      let code = await new Promise((resolve, reject) => scheduleBackendRestart({
        proxyManager: { stopAll: () => calls.push('stopAll') },
        projectRoot: dir,
        getPort: () => 4321,
        onError: reject,
        system: {
          spawn: (_command, args, options) => {
            calls.push({ script: args[1], port: options.env.AGENT_PORTAL_PORT, backend: options.env.PORTAL_BACKEND });
            return { unref() {} };
          },
          exit: resolve,
        },
      }));
      assert.equal(code, 0);
      assert.equal(calls[0], 'stopAll');
      assert.deepEqual([calls[1].port, calls[1].backend], ['4321', '1']);
      let backend = JSON.parse(calls[1].script.split(' ').find(part => part.includes('backend.js')));
      assert.equal(backend, path.resolve('src/node/server/backend.js'));
      assert.ok(fs.existsSync(backend));
    } finally {
      if (previous === undefined) delete process.env.PORTAL_LOCAL_GATEWAY_DIR;
      else process.env.PORTAL_LOCAL_GATEWAY_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the answer of the owner route', () => {
    // The timer never fires, so nothing restarts.
    mock.timers.enable({ apis: ['setTimeout'] });
    let answer = {};
    let res = { writeHead: (status) => { answer.status = status; }, end: (text) => { answer.body = JSON.parse(text); } };
    createOperationRoutes({ proxyManager: {}, projectRoot: '/tmp' })['POST /api/restart']({}, res);
    assert.deepEqual(answer, { status: 200, body: { ok: true, message: 'Restarting...' } });
  });
});
