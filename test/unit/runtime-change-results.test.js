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
import { handoverFile, readHandover, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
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
    handover({ phase: 'rolled_back', generation: 3 });
    results.report();
    assert.deepEqual([entry().failed, signals()[0].outcome], [true, 'rolled_back']);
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
    let own = { generation: 5, commit: COMMIT };
    let after = (change, backend = own) => {
      handover({ phase: 'draining', workDir, previousProcess: ended, ...change });
      return [cancelInterruptedDrain({ stateDir, own: backend }), readHandover(stateDir).phase];
    };
    let untouched = [false, 'draining'];
    assert.deepEqual(after({ previousProcess: readProcessIdentity(process.pid) }), untouched, 'the former backend runs');
    assert.deepEqual(after({ previousProcess: null }), untouched);
    assert.deepEqual(after({}, { ...own, commit: 'c'.repeat(40) }), untouched, 'another version runs');
    assert.deepEqual(after({}, { ...own, generation: 4 }), untouched);
    assert.deepEqual(after({ phase: 'stop_desktop' }), [false, 'stop_desktop'], 'the helper decides from here on');
    fs.writeFileSync(lock, '1');
    assert.deepEqual(after({}), untouched, 'a recovery holds the lock');
    fs.unlinkSync(lock);
    assert.deepEqual(after({}), [true, 'cancelled']);
    assert.equal(fs.existsSync(lock), false);
    results.report();
    results.report();
    assert.deepEqual([signals().length, entry().pending, entry().failed], [1, false, true]);
    assert.match(runtimeSignalText(signals()[0]), /cancelled.*ended during the drain/);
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
