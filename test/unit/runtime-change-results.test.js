import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { MAIN_RIGHTS_STATE_PATH, saveRecord } from '../../src/node/main-rights/right-record.js';
import { createOrchestratorInboxes } from '../../src/node/orchestration/orchestrator-inbox.js';
import { runtimeSignalText } from '../../src/node/orchestration/runtime-signals.js';
import { createChangeResults, supervisorFailureFile } from '../../src/node/runtime-continuity/change-results.js';
import { cancelAbandonedHandover, cancelInterruptedDrain } from '../../src/node/runtime-continuity/desktop-handover.js';
import { takeHelperLock } from '../../src/node/runtime-continuity/desktop-helper-lock.js';
import { handoverFile, readHandover, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
import { publicationFile } from '../../src/node/runtime-continuity/development-publication.js';
import { commitOnMain } from '../../src/node/runtime-continuity/development-releases.js';
import { managedRestartFile } from '../../src/node/runtime-continuity/managed-restart.js';
import { attachRuntimeContinuity, claimRuntimeGeneration } from '../../src/node/runtime-continuity/runtime-continuity.js';
import { StateGraph } from '../../src/node/state-graph.js';

// MAIN learns the end of a restart or an update once, and its history entry gets the result.

const COMMIT = 'a'.repeat(40);
const AUTHORIZATION = Object.freeze({
  cardId: 'card-1',
  taskId: 'task-main',
  commit: COMMIT,
});

describe('the result of a restart or an update', () => {
  let stateDir;
  let graph;
  let results;
  let wakes;
  let signals = () => createOrchestratorInboxes({ stateGraph: graph }).pending('main').map(event => event.payload);
  let entry = () => graph.get(`${MAIN_RIGHTS_STATE_PATH}/change-1`);

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'change-results-'));
    graph = new StateGraph({
      snapshotPath: path.join(stateDir, 'state.json'),
      walPath: path.join(stateDir, 'state.wal'),
      chatsDir: path.join(stateDir, 'chats'),
    });
    wakes = 0;
    results = createChangeResults({
      stateDir,
      stateGraph: graph,
      claimed: () => /** @type {any} */ ({ commit: COMMIT, generation: 4, activationId: null }),
      wake: () => { wakes++; },
    });
    saveRecord(graph, { id: 'change-1', pending: true, failed: false });
  });

  afterEach(() => {
    graph.flush();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function restart(change) {
    writeDurable(managedRestartFile(stateDir), {
      id: 'change-1',
      phase: 'done',
      requestedAt: 1000,
      updatedAt: 3000,
      drain: { suspended: 2 },
      reason: null,
      authorization: AUTHORIZATION,
      ...change,
    });
  }

  function handover(change) {
    writeDurable(handoverFile(stateDir), {
      id: 'change-1',
      stateDir,
      phase: 'stop_desktop',
      previousCommit: COMMIT,
      commit: 'b'.repeat(40),
      fromGeneration: 4,
      authorization: AUTHORIZATION,
      ...change,
    });
  }

  it('reports a restart once and settles its history entry', () => {
    restart({ phase: 'stop_backend' });
    results.report();
    assert.deepEqual([signals(), entry().pending], [[], true]);
    restart();
    results.report();
    results.report();
    assert.deepEqual([signals().length, wakes, entry().pending, entry().failed], [1, 1, false, false]);
    assert.match(runtimeSignalText(signals()[0]), /change-1: done after 2 s, 2 running tasks were suspended/);
  });

  describe('a change without a result', () => {
    const MINUTE = 60_000;
    let now;

    beforeEach(() => {
      now = Date.now();
      results = createChangeResults({
        stateDir,
        stateGraph: graph,
        claimed: () => /** @type {any} */ ({ commit: COMMIT, generation: 4, activationId: null }),
        wake: () => { wakes++; },
        now: () => now,
      });
    });

    function recheck(times = 24) {
      for (let pass = 0; pass < times; pass += 1) results.recheck();
    }

    let open = right => saveRecord(graph, {
      id: 'change-1',
      right,
      action: 'apply',
      taskId: 'task-main',
      pending: true,
      failed: false,
      at: new Date(now).toISOString(),
    });

    it('is told to MAIN once past its deadline, stays open and still reports its result', () => {
      open('restart');
      restart({ phase: 'stop_backend', requestedAt: now, updatedAt: now, fromGeneration: 3, backend: { pid: 41 } });
      now += 5 * MINUTE;
      recheck();
      assert.deepEqual(signals(), [], 'a slow restart is no stall');
      now += 10 * MINUTE;
      recheck(23);
      results.report();
      assert.deepEqual(signals(), [], 'the code that ends the change acts first');
      recheck();
      assert.deepEqual([signals().length, wakes, entry().pending], [1, 1, true]);
      let text = runtimeSignalText(signals()[0]);
      for (let part of [/restart change-1 gave no result/, /phase stop_backend/, /Backend process 41/, /Nothing was repeated/]) assert.match(text, part);
      restart({ requestedAt: now, updatedAt: now });
      results.report();
      assert.deepEqual([signals().map(signal => signal.outcome), entry().pending], [['stalled', 'done'], false]);
    });

    it('is no stall after a sleep of the computer when the change then goes on or ends', () => {
      open('update');
      let publish = change => writeDurable(publicationFile(stateDir), { id: 'change-1', phaseAt: now, updatedAt: now, ...change });
      publish({ phase: 'building' });
      now += 480 * MINUTE;
      recheck(20);
      publish({ phase: 'verifying' });
      recheck(20);
      assert.deepEqual(signals(), []);
      now += 480 * MINUTE;
      recheck(20);
      publish({ phase: 'failed', reason: 'The build failed.' });
      recheck();
      assert.deepEqual(signals().map(signal => signal.outcome), ['cancelled']);
    });

    it('is no stall while the update helper runs, and one when it is gone', () => {
      open('update');
      let workDir = path.join(stateDir, 'work');
      let lock = path.join(workDir, 'helper.lock');
      fs.mkdirSync(workDir);
      fs.writeFileSync(lock, JSON.stringify(readProcessIdentity(process.pid)));
      handover({ phase: 'snapshotting', workDir, updatedAt: now });
      now += 600 * MINUTE;
      recheck();
      assert.deepEqual(signals(), []);
      fs.unlinkSync(lock);
      recheck();
      assert.deepEqual([signals().length, signals()[0].phase], [1, 'snapshotting']);
    });

    it('follows the limit of a publication phase', () => {
      open('update');
      writeDurable(publicationFile(stateDir), { id: 'change-1', phase: 'building', phaseAt: now, updatedAt: now });
      now += 95 * MINUTE;
      recheck();
      assert.deepEqual(signals(), [], 'a long build works');
      now += 10 * MINUTE;
      recheck();
      assert.equal(signals()[0]?.phase, 'building');
    });

    it('names a missing or an unreadable record', () => {
      open('update');
      now += 60 * MINUTE;
      recheck();
      assert.match(signals()[0].detail, /No record of the operation exists/);
      saveRecord(graph, { ...entry(), id: 'change-2' });
      handover({});
      fs.writeFileSync(handoverFile(stateDir), '{');
      for (let pass = 0; pass < 24; pass += 1) assert.throws(() => results.recheck());
      assert.match(signals().at(-1).detail, /cannot be read/);
    });
  });

  it('keeps the result of a restart when the next one begins before the recheck', async () => {
    let kept = Object.fromEntries(['PORTAL_STATE_DIR', 'PORTAL_DESKTOP_MANAGED', 'PORTAL_DESKTOP_RESTART', 'PORTAL_DESKTOP_AUTO_CHECK']
      .map(name => [name, process.env[name]]));
    Object.assign(process.env, {
      PORTAL_STATE_DIR: stateDir,
      PORTAL_DESKTOP_MANAGED: '1',
      PORTAL_DESKTOP_RESTART: '1',
      PORTAL_DESKTOP_AUTO_CHECK: '0',
    });
    let service;
    try {
      claimRuntimeGeneration();
      graph.commit([{ op: 'set', path: 'tasks/busy', value: { status: 'running' } }], 'test');
      service = attachRuntimeContinuity({
        stateGraph: graph,
        proxyManager: { requestFromChild: async () => ({ content: [{ type: 'text', text: '{}' }] }) },
        projectRoot: stateDir,
        getPort: () => 49139,
      });
      restart();
      await new Promise((resolve, reject) => {
        // The busy task misses the deadline, so nothing is restarted.
        let answer = service.managedRestart.start({ actor: 'owner', deadlineMs: 20, onNotRestarted: resolve });
        if (!answer.ok) reject(new Error(answer.reason));
      });
      assert.deepEqual([signals().length, signals()[0]?.outcome, entry().pending, entry().failed], [1, 'done', false, false]);
    } finally {
      service?.stop();
      for (let [name, value] of Object.entries(kept)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('reports a cancelled restart as failed, and the restart of an owner not at all', () => {
    restart({ phase: 'cancelled', reason: 'The backend was not stopped in time.' });
    results.report();
    assert.equal(entry().failed, true);
    assert.match(runtimeSignalText(signals()[0]), /cancelled .*not stopped in time/);
    restart({ id: 'owner-1', authorization: null });
    results.report();
    assert.equal(signals().length, 1);
  });

  it('settles an update that was rolled back', () => {
    handover({ phase: 'rolled_back', generation: 4 });
    results.report();
    assert.equal(entry().pending, true, 'another generation than the restored one reports nothing');
    handover({ phase: 'rolled_back', generation: 3, reason: 'Desktop health gate failed.' });
    results.report();
    assert.deepEqual([entry().failed, signals()[0].outcome], [true, 'rolled_back']);
    assert.match(runtimeSignalText(signals()[0]), /rolled_back.*Desktop health gate failed\./);
  });

  it('ends an update the app never carried out, and releases its hold', async () => {
    let released = 0;
    let release = async () => {
      assert.equal(readHandover(stateDir).phase, 'cancelled', 'the record comes first');
      released++;
    };
    handover({ phase: 'snapshotting' });
    let record = readHandover(stateDir);
    assert.equal(await cancelAbandonedHandover({ record, release }), false, 'the helper goes on');
    handover();
    assert.equal(await cancelAbandonedHandover({ record, release }), true);
    assert.equal(await cancelAbandonedHandover({ record, release }), false);
    results.report();
    assert.deepEqual([released, entry().failed, signals()[0].outcome], [1, true, 'cancelled']);
  });

  it('keeps the hold of an abandoned update until its end is recorded', async () => {
    handover();
    let released = false;
    let dir = path.dirname(handoverFile(stateDir));
    fs.chmodSync(dir, 0o500);
    let ended = cancelAbandonedHandover({
      record: readHandover(stateDir),
      release: async () => { released = true; },
      retryMs: 10,
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.deepEqual([readHandover(stateDir).phase, released], ['stop_desktop', false]);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    assert.equal(await ended, true);
    assert.deepEqual([readHandover(stateDir).phase, released], ['cancelled', true]);
  });

  it('ends an update whose backend ended during the drain, only when nothing else can act on it', () => {
    let { pid } = spawnSync(process.execPath, ['-e', '']);
    let ended = { pid, startedAt: Date.now(), name: 'node' };
    let workDir = path.join(stateDir, 'work');
    let lock = path.join(workDir, 'helper.lock');
    fs.mkdirSync(workDir);
    let own = { generation: 5 };
    let after = (change, backend = own) => {
      handover({ phase: 'draining', workDir, previousProcess: ended, ...change });
      return [cancelInterruptedDrain({ stateDir, own: backend }), readHandover(stateDir).phase];
    };
    let untouched = [false, 'draining'];
    assert.deepEqual(after({ previousProcess: readProcessIdentity(process.pid) }), untouched, 'the former backend runs');
    assert.deepEqual(after({ previousProcess: null }), untouched);
    assert.deepEqual(after({}, { generation: 4 }), untouched);
    for (let name of ['snapshot.json', 'previous.app', 'failed.app']) {
      let left = path.join(workDir, name);
      fs.writeFileSync(left, '');
      let bundles = { previousBundle: path.join(workDir, 'previous.app'), failedBundle: path.join(workDir, 'failed.app') };
      assert.deepEqual(after(bundles), untouched, `${name} shows a switch`);
      fs.unlinkSync(left);
    }
    assert.deepEqual(after({ phase: 'stop_desktop' }), [false, 'stop_desktop'], 'the helper decides from here on');
    fs.writeFileSync(lock, JSON.stringify(readProcessIdentity(process.pid)));
    assert.deepEqual(after({}), untouched, 'a recovery holds the lock');
    fs.unlinkSync(lock);
    assert.deepEqual(after({}), [true, 'cancelled']);
    assert.deepEqual(fs.readdirSync(workDir), []);
    // Another version, which a person installed after the crash, ends it and delivers the result too.
    results = createChangeResults({
      stateDir,
      stateGraph: graph,
      claimed: () => /** @type {any} */ ({ commit: 'c'.repeat(40), generation: 5, activationId: null }),
      wake: () => {},
    });
    results.report();
    results.report();
    assert.deepEqual([signals().length, entry().pending, entry().failed], [1, false, true]);
    assert.match(runtimeSignalText(signals()[0]), /cancelled.*ended during the drain/);
  });

  it('names a lock left behind once, and removes it only when its process is proven gone', (t) => {
    let warned = t.mock.method(console, 'warn', () => {});
    let { pid } = spawnSync(process.execPath, ['-e', '']);
    let own = readProcessIdentity(process.pid);
    let workDir = path.join(stateDir, 'left');
    let lock = path.join(workDir, 'helper.lock');
    fs.mkdirSync(workDir);
    let cancel = (content) => {
      handover({ phase: 'draining', workDir, previousProcess: { pid, startedAt: Date.now(), name: 'node' } });
      fs.writeFileSync(lock, content);
      let tenMinutesAgo = Date.now() / 1000 - 600;
      fs.utimesSync(lock, tenMinutesAgo, tenMinutesAgo);
      let ended = [cancelInterruptedDrain({ stateDir, own: { generation: 5 } }), cancelInterruptedDrain({ stateDir, own: { generation: 5 } })];
      let texts = warned.mock.calls.map(call => String(call.arguments[0]));
      warned.mock.resetCalls();
      return { ended, texts, kept: fs.existsSync(lock) };
    };
    // A lock of an earlier version names only the PID, here one that is in use: nothing tells by what.
    let unproven = cancel(String(process.pid));
    assert.deepEqual([unproven.ended, unproven.kept, unproven.texts.length], [[false, false], true, 1]);
    assert.ok(unproven.texts[0].includes(`${lock} (PID ${process.pid}, 10 min old)`), unproven.texts[0]);
    assert.deepEqual(cancel('').ended, [false, false], 'an unreadable lock stays');
    assert.deepEqual(cancel(JSON.stringify(own)), { ended: [false, false], texts: [], kept: true }, 'its helper works');
    for (let gone of [String(pid), JSON.stringify({ ...own, startedAt: own.startedAt - 60_000 })]) {
      let removed = cancel(gone);
      assert.deepEqual([removed.ended, removed.kept, removed.texts.length], [[true, false], false, 1]);
      assert.match(removed.texts[0], /removed the lock of an ended helper: .*helper\.lock \(PID \d+, 10 min old\)/);
    }
  });

  it('leaves a handover alone that changed while it took the lock', (t) => {
    let workDir = path.join(stateDir, 'changed');
    fs.mkdirSync(workDir);
    let { pid } = spawnSync(process.execPath, ['-e', '']);
    let draining = { phase: 'draining', workDir, previousProcess: { pid, startedAt: Date.now(), name: 'node' } };
    handover(draining);
    let link = fs.linkSync;
    t.mock.method(fs, 'linkSync', (from, to) => {
      handover({ ...draining, phase: 'stop_desktop' });
      link(from, to);
    });
    assert.equal(cancelInterruptedDrain({ stateDir, own: { generation: 5 } }), false);
    assert.equal(readHandover(stateDir).phase, 'stop_desktop');
    assert.deepEqual(fs.readdirSync(workDir), [], 'its lock is released');
  });

  it('puts the lock back that another process took while the one of an ended helper was removed', (t) => {
    let workDir = path.join(stateDir, 'taken');
    let lock = path.join(workDir, 'helper.lock');
    fs.mkdirSync(workDir);
    let { pid } = spawnSync(process.execPath, ['-e', '']);
    fs.writeFileSync(lock, String(pid));
    let other = JSON.stringify(readProcessIdentity(process.pid));
    let rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      fs.writeFileSync(`${lock}.other`, other);
      rename(`${lock}.other`, lock);
      rename(from, to);
    });
    let taken = takeHelperLock(workDir);
    assert.deepEqual([taken.release, taken.holder.pid, taken.holder.state], [null, process.pid, 'running']);
    assert.equal(fs.readFileSync(lock, 'utf8'), other);
    assert.deepEqual(fs.readdirSync(workDir), ['helper.lock']);
  });

  it('writes a failure without a readable time', () => {
    for (let at of [undefined, null, 'soon', Number.MAX_VALUE]) {
      let text = runtimeSignalText({ channel: 'supervisor_failure', at, journalId: 'j1' });
      assert.match(text, /stopped starting the backend \(journal/);
    }
  });

  it('reports the failure the app recorded once a backend is healthy', async () => {
    let file = supervisorFailureFile(stateDir);
    writeDurable(file, { id: 'failure-1', at: 5000 });
    await results.reportSupervisorFailure(async () => ({ ok: false }));
    assert.deepEqual([signals().length, fs.existsSync(file)], [0, true]);
    await results.reportSupervisorFailure(async () => ({ ok: true }));
    await results.reportSupervisorFailure(async () => ({ ok: true }));
    assert.deepEqual([signals().length, wakes, fs.existsSync(file)], [1, 1, false]);
    assert.match(runtimeSignalText(signals()[0]), /1970-01-01T00:00:05/);
  });
});

describe('a commit on the published main branch', () => {
  let answer;
  let original = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = async () => answer;
  });

  afterEach(() => {
    globalThis.fetch = original;
  });

  it('is one that main contains; an unreadable answer is an error, not a yes', async () => {
    let compared = (status, sha = COMMIT) => Response.json({ status, base_commit: { sha } });
    let expected = [[compared('ahead'), true], [compared('identical'), true], [compared('behind'), false],
      [compared('diverged'), false], [compared('ahead', 'b'.repeat(40)), false], [new Response('', { status: 404 }), false]];
    for (let [response, contained] of expected) {
      answer = response;
      assert.equal(await commitOnMain(COMMIT), contained);
    }
    answer = new Response('', { status: 500 });
    await assert.rejects(commitOnMain(COMMIT));
    assert.equal(await commitOnMain('main'), false);
  });
});
