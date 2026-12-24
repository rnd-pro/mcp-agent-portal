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
let refused;
let outcome;

beforeEach(() => {
  restarts = [];
  port = 4321;
  refused = null;
  outcome = { ended: false, ok: false };
  harness = createRightsHarness({
    portalPort: () => port,
    commit: () => 'c'.repeat(40),
    changeOutcome: () => outcome,
    restart: {
      refusal: () => refused,
      start(request) {
        restarts.push({ ...request, rows: harness.rowKeys() });
        return { ok: true, id: 'restart-1' };
      },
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

  it('refuses while no managed restart can start, at the preview and again at the apply', async () => {
    let preview = await harness.call({ action: 'preview', ...RESTART });
    refused = { reason: 'desktop_restart_unsupported', message: 'Update the app.' };
    let applied = await harness.call({ action: 'apply', previewId: preview.previewId });
    assert.deepEqual([applied.ok, applied.error], [false, 'Update the app.']);
    assert.equal((await harness.call({ action: 'preview', ...RESTART })).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'desktop_restart_unsupported');
    assert.equal(restarts.length, 0);
  });

  it('records a restart that does not take place after the answer', async () => {
    let { recordId } = await harness.applied(RESTART);
    assert.equal(restarts[0].taskId, 'task-main');
    restarts[0].onNotRestarted();
    assert.equal(harness.rowKeys().at(-1), 'main_right.apply:failed');
    let { history } = await harness.call({ action: 'list' });
    assert.equal(history.find(entry => entry.id === recordId).failed, true);
  });

  it('stays pending until the restart has ended, under one id, after one notice', async () => {
    harness.readyCard('release');
    let { recordId, pending } = await harness.applied({ ...RESTART, cardId: 'release' });
    let entry = async () => (await harness.call({ action: 'list' })).history.find(item => item.id === recordId);
    let authorization = { cardId: 'release', taskId: 'task-main', commit: 'c'.repeat(40) };
    assert.deepEqual([restarts[0].id, restarts[0].authorization, pending], [recordId, authorization, true]);
    assert.equal((await entry()).pending, true);
    let notices = Object.values(harness.sg.get('workflowTransitions')).flatMap(event => event.sideEffects ?? [])
      .filter(effect => effect.channel === 'runtime_notice');
    assert.deepEqual(notices.map(item => [item.changeId, item.right, item.commit]), [[recordId, 'restart', authorization.commit]]);
    outcome = { ended: true, ok: true };
    assert.deepEqual([(await entry()).pending, (await entry()).failed], [false, false]);
  });

  it('records a restart that failed, and one that never began', async () => {
    let failedAfter = async (result) => {
      let { recordId } = await harness.applied(RESTART);
      outcome = result;
      return (await harness.call({ action: 'list' })).history.find(item => item.id === recordId).failed;
    };
    assert.equal(await failedAfter({ ended: true, ok: false }), true);
    assert.equal(await failedAfter(null), true);
    assert.equal((await harness.call({ action: 'preview', ...RESTART, cardId: 'nowhere' })).ok, false);
  });

  it('refuses arguments and a process that is not the listening backend', async () => {
    assert.equal((await harness.call({ action: 'preview', ...RESTART, projectRoot: '/x' })).ok, false);
    port = null;
    assert.equal((await harness.call({ action: 'preview', ...RESTART })).ok, false);
    assert.equal(restarts.length, 0);
  });
});

describe('the restart of the owner route', () => {
  it('starts the backend script on the same port and then exits', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-backend-'));
    let previous = process.env.PORTAL_LOCAL_GATEWAY_DIR;
    process.env.PORTAL_LOCAL_GATEWAY_DIR = path.join(dir, 'gateway');
    process.env.PORTAL_RUNTIME_GENERATION = '7';
    process.env.PORTAL_RUNTIME_ACTIVATION = 'activation-7';
    try {
      let calls = [];
      let code = await new Promise((resolve, reject) => scheduleBackendRestart({
        proxyManager: { stopAll: () => calls.push('stopAll') },
        projectRoot: dir,
        getPort: () => 4321,
        onError: reject,
        system: {
          spawn: (_command, args, options) => {
            calls.push({ script: args[1], port: options.env.AGENT_PORTAL_PORT, backend: options.env.PORTAL_BACKEND, env: options.env });
            return { unref() {} };
          },
          exit: resolve,
        },
      }));
      assert.equal(code, 0);
      assert.equal(calls[0], 'stopAll');
      assert.deepEqual([calls[1].port, calls[1].backend], ['4321', '1']);
      assert.equal(calls[1].env.PORTAL_RUNTIME_GENERATION, undefined, 'the successor claims the next generation');
      assert.equal(calls[1].env.PORTAL_RUNTIME_ACTIVATION, undefined);
      let backend = JSON.parse(calls[1].script.split(' ').find(part => part.includes('backend.js')));
      assert.equal(backend, path.resolve('src/node/server/backend.js'));
      assert.ok(fs.existsSync(backend));
    } finally {
      delete process.env.PORTAL_RUNTIME_GENERATION;
      delete process.env.PORTAL_RUNTIME_ACTIVATION;
      if (previous === undefined) delete process.env.PORTAL_LOCAL_GATEWAY_DIR;
      else process.env.PORTAL_LOCAL_GATEWAY_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts nothing itself under the desktop app', () => {
    process.env.PORTAL_DESKTOP_MANAGED = '1';
    try {
      let started = false;
      let refusedCall = () => scheduleBackendRestart({
        proxyManager: {},
        projectRoot: '/tmp',
        getPort: () => 4321,
        onError() {},
        system: {
          spawn() { started = true; },
          exit() { started = true; },
        },
      });
      assert.throws(refusedCall, /desktop app/);
      let answer = {};
      let res = { writeHead: (status) => { answer.status = status; }, end: (text) => { answer.body = JSON.parse(text); } };
      createOperationRoutes({ proxyManager: {}, projectRoot: '/tmp' })['POST /api/restart']({ headers: {} }, res);
      assert.deepEqual([answer.status, answer.body.reason, started], [409, 'runtime_unavailable', false]);
    } finally {
      delete process.env.PORTAL_DESKTOP_MANAGED;
    }
  });

  it('keeps the answer of the owner route', () => {
    // The timer never fires, so nothing restarts.
    mock.timers.enable({ apis: ['setTimeout'] });
    let answer = {};
    let res = { writeHead: (status) => { answer.status = status; }, end: (text) => { answer.body = JSON.parse(text); } };
    createOperationRoutes({ proxyManager: {}, projectRoot: '/tmp' })['POST /api/restart']({ headers: {} }, res);
    assert.deepEqual(answer, { status: 200, body: { ok: true, message: 'Restarting...' } });
  });
});
