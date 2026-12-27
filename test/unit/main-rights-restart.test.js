import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

let previousGateway = process.env.PORTAL_LOCAL_GATEWAY_DIR;
let gatewayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-backend-'));
after(cleanupGateway);

function cleanupGateway() {
  if (previousGateway === undefined) delete process.env.PORTAL_LOCAL_GATEWAY_DIR;
  else process.env.PORTAL_LOCAL_GATEWAY_DIR = previousGateway;
  fs.rmSync(gatewayDir, {
    recursive: true,
    force: true,
  });
}

process.env.PORTAL_LOCAL_GATEWAY_DIR = gatewayDir;
let createRightsHarness;
let createOperationRoutes;
let scheduleBackendRestart;
let removeOwnedGatewayPid;
try {
  ({
    createRightsHarness,
  } = await import('./fixtures/main-rights.js'));
  ({
    createOperationRoutes,
  } = await import('../../src/node/server/routes/operation-routes.js'));
  ({
    scheduleBackendRestart,
    removeOwnedGatewayPid,
  } = await import('../../src/node/server/restart-backend.js'));
} catch (error) {
  cleanupGateway();
  throw error;
}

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
  let gateDirectories = () => fs.readdirSync(gatewayDir, {
    withFileTypes: true,
  })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('restart-'))
    .map(entry => path.join(gatewayDir, entry.name));
  let gateCommitted = () => gateDirectories().some(dir => fs.existsSync(path.join(dir, 'commit')));

  let observeCommit = (calls, portFile) => {
    let mkdir = fs.mkdirSync;
    fs.mkdirSync = (target, ...args) => {
      let isCommit = typeof target === 'string' && path.basename(target) === 'commit'
        && path.dirname(path.dirname(target)) === gatewayDir;
      if (!isCommit) return mkdir(target, ...args);
      let observation = {
        commit: true,
        portExists: fs.existsSync(portFile),
        committedBefore: gateCommitted(),
      };
      let result = mkdir(target, ...args);
      observation.committedAfter = fs.existsSync(target);
      calls.push(observation);
      return result;
    };
    syncBuiltinESMExports();
    return () => {
      fs.mkdirSync = mkdir;
      syncBuiltinESMExports();
    };
  };

  afterEach(() => {
    for (let dir of gateDirectories()) {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  });

  let createRestartFixture = (pid = process.pid) => {
    let calls = [];
    let child = new EventEmitter();
    let portFile = path.join(gatewayDir, 'backends', 'portal.json');
    let pidFile = path.join(gatewayDir, 'gateway.pid');
    fs.mkdirSync(path.dirname(portFile), {
      recursive: true,
    });
    fs.writeFileSync(portFile, 'isolated port');
    let pidContents = JSON.stringify({
      pid,
    });
    fs.writeFileSync(pidFile, pidContents);
    child.unref = () => calls.push('unref');
    let system = {
      spawn: (command, args, options) => {
        calls.push({
          command,
          script: args[1],
          options,
          gateCommitted: gateCommitted(),
          gates: gateDirectories(),
        });
        setImmediate(() => {
          calls.push('child event');
          child.emit('spawn');
        });
        return child;
      },
      exit: code => {
        let committed = gateCommitted();
        let pidBefore = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : null;
        assert.equal(pidBefore, pidContents, 'the PID file must survive until backend exit');
        removeOwnedGatewayPid(gatewayDir);
        calls.push({
          exit: code,
          portExists: fs.existsSync(portFile),
          pidExists: fs.existsSync(pidFile),
          pidBefore,
          committed,
        });
      },
    };
    let proxyManager = {
      stopAll: () => calls.push({
        stopAll: true,
        portExists: fs.existsSync(portFile),
        pidExists: fs.existsSync(pidFile),
        committed: gateCommitted(),
      }),
    };
    return {
      calls,
      child,
      system,
      proxyManager,
      portFile,
      pidFile,
      pidContents,
    };
  };

  it('starts the backend script on the same port and then exits', async () => {
    let previousGeneration = process.env.PORTAL_RUNTIME_GENERATION;
    let previousActivation = process.env.PORTAL_RUNTIME_ACTIVATION;
    process.env.PORTAL_RUNTIME_GENERATION = '7';
    process.env.PORTAL_RUNTIME_ACTIVATION = 'activation-7';
    let restoreCommit;
    try {
      let fixture = createRestartFixture();
      restoreCommit = observeCommit(fixture.calls, fixture.portFile);
      let {
        calls,
        system,
        proxyManager,
      } = fixture;
      await new Promise((resolve, reject) => {
        scheduleBackendRestart({
          proxyManager,
          projectRoot: gatewayDir,
          getPort: () => 4321,
          onError: reject,
          system: {
            spawn: system.spawn,
            exit: code => {
              try {
                system.exit(code);
                resolve();
              } catch (error) {
                reject(error);
              }
            },
          },
        });
        assert.deepEqual(calls, [], 'nothing happens before the answer delay');
      });
      assert.equal(calls.length, 6);
      assert.deepEqual(calls.slice(1), [
        'child event',
        'unref',
        {
          stopAll: true,
          portExists: true,
          pidExists: true,
          committed: false,
        },
        {
          commit: true,
          portExists: false,
          committedBefore: false,
          committedAfter: true,
        },
        {
          exit: 0,
          portExists: false,
          pidExists: false,
          pidBefore: JSON.stringify({
            pid: process.pid,
          }),
          committed: true,
        },
      ]);
      let {
        command,
        script,
        options,
        gates,
        gateCommitted: committedAtSpawn,
      } = calls[0];
      assert.equal(command, '/bin/sh');
      assert.equal(options.detached, true);
      assert.equal(committedAtSpawn, false);
      assert.equal(gates.length, 1);
      let gate = path.join(gates[0], 'commit');
      let quote = value => '\'' + value.replaceAll('\'', '\'\\\'\'') + '\'';
      assert.ok(script.includes('[ -d ' + quote(gate) + ' ]'));
      assert.ok(script.includes('rmdir ' + quote(gate) + ' && rmdir ' + quote(gates[0]) + ' && exec'));
      assert.deepEqual([
        options.env.AGENT_PORTAL_PORT,
        options.env.PORTAL_BACKEND,
      ], [
        '4321',
        '1',
      ]);
      assert.equal(
        options.env.PORTAL_RUNTIME_GENERATION,
        undefined,
        'the successor claims the next generation',
      );
      assert.equal(options.env.PORTAL_RUNTIME_ACTIVATION, undefined);
      let backend = JSON.parse(script.split(' ').find(part => part.includes('backend.js')));
      assert.equal(backend, path.resolve('src/node/server/backend.js'));
      assert.ok(fs.existsSync(backend));
    } finally {
      restoreCommit?.();
      if (previousGeneration === undefined) delete process.env.PORTAL_RUNTIME_GENERATION;
      else process.env.PORTAL_RUNTIME_GENERATION = previousGeneration;
      if (previousActivation === undefined) delete process.env.PORTAL_RUNTIME_ACTIVATION;
      else process.env.PORTAL_RUNTIME_ACTIVATION = previousActivation;
    }
  });

  it('reports a spawn error without cleaning up or exiting', async () => {
    let {
      calls,
      child,
      system,
      proxyManager,
      portFile,
      pidFile,
    } = createRestartFixture();
    let failure = new Error('Spawn failed');
    system.spawn = () => {
      calls.push('spawn');
      setImmediate(() => {
        calls.push('child error');
        child.emit('error', failure);
      });
      return child;
    };
    let observed = await new Promise(resolve => scheduleBackendRestart({
      proxyManager,
      projectRoot: gatewayDir,
      getPort: () => 4321,
      onError: resolve,
      system,
    }));
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(observed, failure);
    assert.deepEqual(calls, [
      'spawn',
      'child error',
    ]);
    assert.equal(child.listenerCount('spawn'), 0);
    assert.equal(fs.readFileSync(portFile, 'utf8'), 'isolated port');
    assert.equal(fs.readFileSync(pidFile, 'utf8'), JSON.stringify({
      pid: process.pid,
    }));
    assert.deepEqual(gateDirectories(), []);
  });

  it('preserves a foreign PID when the backend exits', async () => {
    let {
      calls,
      system,
      proxyManager,
      pidFile,
      pidContents,
    } = createRestartFixture(process.pid + 1);
    await new Promise((resolve, reject) => scheduleBackendRestart({
      proxyManager,
      projectRoot: gatewayDir,
      getPort: () => 4321,
      onError: reject,
      system: {
        spawn: system.spawn,
        exit: code => {
          try {
            system.exit(code);
            resolve();
          } catch (error) {
            reject(error);
          }
        },
      },
    }));
    assert.equal(fs.readFileSync(pidFile, 'utf8'), pidContents);
    assert.deepEqual(calls.at(-1), {
      exit: 0,
      portExists: false,
      pidExists: true,
      pidBefore: pidContents,
      committed: true,
    });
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
