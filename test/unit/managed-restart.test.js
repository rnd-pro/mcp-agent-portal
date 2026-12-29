import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { advanceActivation, readActivation } from '../../src/node/runtime-continuity/activation-record.js';
import { createRuntimeActivation } from '../../src/node/runtime-continuity/activation.js';
import { admissionHold, clearAdmissionHold, setAdmissionHold } from '../../src/node/runtime-continuity/admission-hold.js';
import { createRuntimeDrain } from '../../src/node/runtime-continuity/drain.js';
import { claimGeneration } from '../../src/node/runtime-continuity/generation.js';
import { createManagedRestart, readManagedRestart } from '../../src/node/runtime-continuity/managed-restart.js';
import { StateGraph } from '../../src/node/state-graph.js';

// One restart of the backend: it drains, asks one starter, and takes up its work again when nobody restarts it.

const DESKTOP_ENV = Object.freeze({
  PORTAL_DESKTOP_MANAGED: '1',
  PORTAL_DESKTOP_RESTART: '1',
});
const HEALTHY = Object.freeze({
  ok: true,
  checks: [],
});

describe('managed restart', () => {
  let tmpDir;
  let stateDir;
  let graph;
  let own;
  let intake;
  let suspends;

  function claim(commit = 'a'.repeat(40)) {
    return claimGeneration({
      stateDir,
      identity: {
        commit,
        version: '0.0.0-test',
        stateSchema: 1,
        releaseDir: tmpDir,
      },
    });
  }

  function endedProcess() {
    let { pid } = spawnSync(process.execPath, ['-e', '']);
    return {
      pid,
      startedAt: Date.now(),
      name: 'node',
    };
  }

  function runtimeDrain(stopsAtCheckpoint = true) {
    return createRuntimeDrain({
      stateGraph: graph,
      callPool: async (_name, args) => {
        suspends.push(args);
        if (stopsAtCheckpoint && !args.release) {
          graph.commit([{ op: 'set', path: `tasks/${args.task_id}`, value: { status: 'done', suspended: true } }], 'test');
        }
        return { content: [{ type: 'text', text: '{"requested":true}' }] };
      },
      intake: {
        pause: () => { intake.push('pause'); },
        resume: () => { intake.push('resume'); },
      },
      pollMs: 5,
    });
  }

  function restart(options = {}) {
    return createManagedRestart({
      stateDir,
      stateGraph: graph,
      drain: runtimeDrain(),
      identity: () => own,
      otherHandover: () => null,
      replaceSelf: () => assert.fail('the backend started a successor itself'),
      env: DESKTOP_ENV,
      stopDeadlineMs: 60,
      ...options,
    });
  }

  let requested = (service, request = {}) => new Promise((resolve, reject) => {
    let answer = service.start({
      actor: 'owner',
      onNotRestarted: resolve,
      ...request,
    });
    if (!answer.ok) reject(new Error(answer.reason));
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-restart-'));
    stateDir = path.join(tmpDir, 'state');
    graph = new StateGraph({
      snapshotPath: path.join(stateDir, 'state.json'),
      walPath: path.join(stateDir, 'state.wal'),
      chatsDir: path.join(stateDir, 'chats'),
    });
    graph.commit([{ op: 'set', path: 'tasks/task-1', value: { status: 'running' } }], 'test');
    own = claim();
    intake = [];
    suspends = [];
  });

  afterEach(() => {
    clearAdmissionHold();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('drains, asks the desktop app, and takes up its work again without an answer', async () => {
    let service = restart({ stopDeadlineMs: 300 });
    let ended = requested(service);
    assert.equal(readManagedRestart(stateDir).phase, 'draining');
    while (readManagedRestart(stateDir).phase === 'draining') await new Promise(resolve => setTimeout(resolve, 5));
    let asked = readManagedRestart(stateDir);
    assert.deepEqual([asked.phase, asked.backend.pid, asked.drain.suspended], ['stop_backend', process.pid, 1]);
    assert.ok(admissionHold(), 'nothing new starts while the app stops the backend');
    assert.equal(service.refusal().reason, 'restart_in_progress');
    let record = await ended;
    assert.deepEqual([record.phase, readManagedRestart(stateDir).phase], ['cancelled', 'cancelled']);
    assert.equal(admissionHold(), null);
    assert.deepEqual(intake, ['pause', 'resume']);
    assert.equal(service.refusal(), null);
  });

  it('cancels at the drain deadline and withdraws the open suspension', async () => {
    let record = await requested(restart({ drain: runtimeDrain(false) }), { deadlineMs: 40 });
    assert.deepEqual([record.phase, record.drain.unsettled, record.stopRequestedAt], ['cancelled', 1, null]);
    assert.deepEqual(suspends.map(args => args.release ?? false), [false, true]);
    assert.equal(admissionHold(), null);
  });

  it('releases the hold when the restart fails after the drain', async () => {
    let record = await requested(restart({ stateGraph: { flush() { throw new Error('disk full'); } } }));
    assert.deepEqual([record.phase, record.reason], ['failed', 'disk full']);
    assert.equal(admissionHold(), null);
    assert.deepEqual(intake, ['pause', 'resume']);
  });

  it('keeps the hold until the withdrawn request is recorded', async () => {
    let service = restart({
      stopDeadlineMs: 100,
      recordRetryMs: 10,
    });
    let ended = requested(service);
    let dir = path.join(stateDir, 'runtime-continuity');
    while (readManagedRestart(stateDir).phase === 'draining') await new Promise(resolve => setTimeout(resolve, 5));
    fs.chmodSync(dir, 0o500);
    try {
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(readManagedRestart(stateDir).phase, 'stop_backend');
      assert.ok(admissionHold(), 'the app can still stop this backend');
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    assert.equal((await ended).phase, 'cancelled');
    assert.equal(readManagedRestart(stateDir).phase, 'cancelled');
    assert.equal(admissionHold(), null);
    assert.equal(service.refusal(), null);
  });

  it('delivers the result of the last restart before a new one replaces its record', async () => {
    let last = await requested(restart());
    let seen = [];
    let reportLast = () => { seen.push(readManagedRestart(stateDir).id); };
    await requested(restart({ reportLast }));
    assert.deepEqual(seen, [last.id]);
    let kept = readManagedRestart(stateDir).id;
    let answer = restart({ reportLast() { throw new Error('disk full'); } }).start({ actor: 'owner' });
    assert.deepEqual([answer.ok, answer.reason], [false, 'last_result_unreported']);
    assert.deepEqual([readManagedRestart(stateDir).id, admissionHold()], [kept, null]);
  });

  it('starts its successor itself only without a desktop app', async () => {
    let calls = 0;
    let record = await requested(restart({
      env: {},
      replaceSelf(onError) {
        calls += 1;
        onError(new Error('spawn failed'));
      },
    }));
    assert.deepEqual([calls, record.phase, record.reason], [1, 'cancelled', 'spawn failed']);
    assert.equal(admissionHold(), null);
  });

  it('refuses an app without support, a foreign drain and another handover, and changes nothing', () => {
    let start = options => restart(options).start({ actor: 'owner' });
    let unsupported = start({ env: { SYMBIOTE_DESKTOP_PARENT_PID: String(process.pid) } });
    assert.deepEqual([unsupported.ok, unsupported.reason], [false, 'desktop_restart_unsupported']);
    assert.match(unsupported.message, /Update the app/);
    assert.equal(start({ otherHandover: () => 'desktop_handover_in_progress' }).reason, 'desktop_handover_in_progress');
    setAdmissionHold({ reason: 'test', drainId: 'other' });
    assert.equal(start().reason, 'runtime_drain_active');
    assert.equal(admissionHold().drainId, 'other');
    assert.equal(readManagedRestart(stateDir), null);
    assert.deepEqual(intake, []);
  });

  describe('completed by the next backend', () => {
    let runtime = (health = HEALTHY, claimedAt = Date.now()) => ({
      claimedAt,
      health: async () => health,
    });

    async function interrupted(phase, backend) {
      if (!readManagedRestart(stateDir)) await requested(restart());
      let file = path.join(stateDir, 'runtime-continuity', 'managed-restart.json');
      fs.writeFileSync(file, JSON.stringify({ ...readManagedRestart(stateDir), phase, reason: null, backend }));
      own = claim();
    }

    it('waits for the end of the former process and for its own health', async () => {
      await interrupted('stop_backend', own.process);
      let service = restart();
      assert.equal(await service.settle(runtime()), null, 'the former backend still runs');
      await interrupted('stop_backend', endedProcess());
      let unhealthy = { ok: false, checks: [{ name: 'pool', state: 'unavailable' }] };
      assert.equal(await service.settle(runtime(unhealthy)), null);
      let done = await service.settle(runtime());
      assert.deepEqual([done.phase, done.result.generation], ['done', own.generation]);
      assert.equal(await service.settle(runtime()), null, 'a completed restart is reported once');
    });

    it('records a restart that never became healthy and a crash during the drain as failed', async () => {
      await interrupted('stop_backend', endedProcess());
      let unhealthy = { ok: false, checks: [{ name: 'pool', state: 'unavailable' }] };
      let late = await restart().settle(runtime(unhealthy, Date.now() - 61_000));
      assert.deepEqual([late.phase, late.reason], ['failed', 'The restarted backend is not healthy: pool.']);
      assert.equal(late.interruptedDrainId, undefined);
      await interrupted('draining', endedProcess());
      let crashed = await restart().settle(runtime());
      assert.deepEqual([crashed.phase, crashed.reason], ['failed', 'The backend ended during the drain.']);
      assert.equal(crashed.interruptedDrainId, `restart-${crashed.id}`);
      assert.equal(restart().refusal(), null);
    });
  });

  describe('activation the backend survives', () => {
    async function activated(spawnActivator) {
      let releaseDir = path.join(tmpDir, 'candidate');
      let commit = 'b'.repeat(40);
      fs.mkdirSync(path.join(releaseDir, 'src', 'node', 'server'), { recursive: true });
      fs.writeFileSync(path.join(releaseDir, 'src', 'node', 'server', 'backend.js'), '');
      fs.writeFileSync(path.join(releaseDir, 'release.json'), JSON.stringify({ commit, stateSchema: 1 }));
      let activation = createRuntimeActivation({
        stateDir,
        stateGraph: graph,
        drain: runtimeDrain(),
        identity: () => own,
        projectRoot: tmpDir,
        getPort: () => 49139,
        spawnActivator,
      });
      let candidate = { commit, releaseDir };
      let { activationId } = activation.start({
        candidate,
        cardId: null,
        cardVersion: null,
        commandId: null,
        actor: 'test',
        snapshotId: activation.plan(candidate, null).snapshotId,
      });
      while (!intake.includes('resume')) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(activation.refusal(candidate), null, 'the candidate can be activated again');
      let again = runtimeDrain();
      assert.equal((await again.drain({ drainId: 'next', reason: 'test', deadlineMs: 100 })).outcome, 'drained');
      await again.release();
      return readActivation(stateDir, activationId);
    }

    it('releases the hold when the stop of this backend was not proven', { timeout: 5_000 }, async () => {
      let record = await activated((id, onEnd) => {
        assert.ok(admissionHold());
        advanceActivation(stateDir, id, 'failed', Date.now(), { detail: { reason: 'generation 1 did not stop (unknown)' } });
        onEnd();
      });
      assert.equal(record.phase, 'failed');
      assert.equal(admissionHold(), null);
    });

    it('fails and releases when the activator dies or cannot start', { timeout: 5_000 }, async () => {
      let record = await activated((_id, onEnd) => onEnd());
      assert.equal(record.phase, 'failed');
      assert.equal(admissionHold(), null);
      own = claim();
      intake = [];
      record = await activated(() => { throw new Error('spawn failed'); });
      assert.equal(record.phase, 'failed');
      assert.equal(admissionHold(), null);
    });
  });
});
