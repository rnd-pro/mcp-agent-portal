import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { TASK_RECORD_TTL_MS } from '../../src/node/proxy/task-record-purge.js';
import { createLoadReconciler } from '../../src/node/runtime-continuity/load-reconcile.js';
import { claimGeneration, createGenerationFence, readGeneration } from '../../src/node/runtime-continuity/generation.js';
import { createRuntimeDrain } from '../../src/node/runtime-continuity/drain.js';
import { admissionHold } from '../../src/node/runtime-continuity/admission-hold.js';
import { createRuntimeActivation } from '../../src/node/runtime-continuity/activation.js';
import { listActivations } from '../../src/node/runtime-continuity/activation-record.js';
import { readBuildIdentity } from '../../src/node/runtime-continuity/build-identity.js';
import { signalDesktopHandover } from '../../src/node/orchestration/runtime-signals.js';
import { createOrchestratorInboxes } from '../../src/node/orchestration/orchestrator-inbox.js';
import { derivePrincipal, evaluateIntent } from '../../src/node/server/principal.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

// Runtime continuity (M1-M3, M7): a restarted backend tells a finished, live or suspended run from a lost one,
// a drain stops intake and parks running tasks at their checkpoint, and only the owner activates a release.

const CURRENT_SHA = 'a'.repeat(40);
const CANDIDATE_SHA = 'b'.repeat(40);

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
  });
  fs.writeFileSync(file, JSON.stringify(value));
}

function poolText(value) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(value),
      },
    ],
  };
}

describe('runtime continuity', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-continuity-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('preserves a running task when its recorded worker cannot be verified', () => {
    let ledgerDir = path.join(tmpDir, 'ledger');
    let runControlsDir = path.join(tmpDir, 'controls');
    let identity = { pid: 999999, startedAt: 1000, name: 'worker' };
    writeJson(path.join(ledgerDir, 'slots.json'), {
      slots: { slot: { taskId: 'task', status: 'running', identity } },
    });
    let reconcile = readTable => createLoadReconciler({ ledgerDir, runControlsDir, readTable });
    let unknown = reconcile(() => { throw new Error('Unavailable'); })('task', { status: 'running' });
    assert.equal(unknown.outcome, 'process_unverified');
    assert.equal(unknown.task.status, 'running');
    assert.deepEqual(unknown.task.continuity.process, identity);
    assert.equal(reconcile(() => ({ rows: new Map() }))('task', unknown.task).outcome, 'process_unverified');
    let table = { rows: new Map([[identity.pid, identity]]) };
    assert.equal(reconcile(() => table)('task', unknown.task).outcome, 'process_alive');
    table.rows.set(identity.pid, { ...identity, name: 'other' });
    assert.equal(reconcile(() => table)('task', unknown.task).outcome, 'lost');
  });

  it('recovers a handover signal interrupted between journal and inbox writes', () => {
    let graph = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let inbox = createOrchestratorInboxes({ stateGraph: graph });
    inbox.enterWaiting('main', { consumedIds: [], reason: 'awaiting results' });
    let interrupted = true;
    let stateGraph = {
      get: key => graph.get(key),
      commit(ops, ...args) {
        if (interrupted && ops.some(op => op.path === 'orchestratorInboxes/main')) {
          interrupted = false;
          throw new Error('Inbox unavailable');
        }
        return graph.commit(ops, ...args);
      },
    };
    let handover = { id: 'handover', phase: 'committed' };
    assert.throws(() => signalDesktopHandover(stateGraph, handover), /Inbox unavailable/);
    assert.equal(signalDesktopHandover(stateGraph, handover), true);
    assert.equal(signalDesktopHandover(stateGraph, handover), false);
    assert.equal(inbox.pending('main').length, 1);
    assert.equal(inbox.read('main').wakes, 1);
    assert.equal(signalDesktopHandover(stateGraph, { id: 94, phase: 'committed' }), false);
    assert.throws(
      () => signalDesktopHandover(stateGraph, { ...handover, phase: 'rolled_back' }), /conflicts/,
    );
    graph.flush();
  });

  it('loads a run the previous backend left running as adopted, alive or suspended before it calls it lost', () => {
    let stateDir = path.join(tmpDir, 'state');
    let ledgerDir = path.join(stateDir, 'agent-pool-ledger');
    let runControlsDir = path.join(stateDir, 'run-controls');
    writeJson(path.join(ledgerDir, 'results', 'finished.json'), {
      taskId: 'finished',
      status: 'done',
      result: {
        sessionId: 'session-finished',
        response: 'Built.',
        providerLimit: { until: 9 },
      },
      completedAt: 5,
    });
    writeJson(path.join(ledgerDir, 'slots.json'), {
      slots: {
        'slot-1': {
          taskId: 'alive',
          status: 'running',
          pid: process.pid,
          identity: readProcessIdentity(process.pid),
        },
      },
    });
    writeJson(path.join(runControlsDir, 'parked.json.reached'), {
      at: 7,
      reason: 'runtime activation',
    });
    let sg = new StateGraph({
      snapshotPath: path.join(stateDir, 'state.json'),
      walPath: path.join(stateDir, 'state.wal'),
      chatsDir: path.join(stateDir, 'chats'),
    });
    sg.load();
    sg.commit(['finished', 'alive', 'parked', 'gone'].map(id => ({
      op: 'set',
      path: `tasks/${id}`,
      value: {
        status: 'running',
        sessionId: `session-${id}`,
      },
    })), 'test', { durable: true });
    sg.flush?.();
    sg._writeSnapshotSync?.();

    let restarted = new StateGraph({
      snapshotPath: path.join(stateDir, 'state.json'),
      walPath: path.join(stateDir, 'state.wal'),
      chatsDir: path.join(stateDir, 'chats'),
      reconcileRunningTask: createLoadReconciler({
        ledgerDir,
        runControlsDir,
      }),
    });
    restarted.load();
    let status = id => restarted.get(`tasks/${id}`)?.status;
    assert.deepEqual(['finished', 'alive', 'parked', 'gone'].map(status), ['done', 'running', 'done', 'lost']);
    assert.equal(restarted.get('tasks/finished').sessionId, 'session-finished', 'the finished result is adopted');
    assert.deepEqual(restarted.get('tasks/finished').providerLimit, { until: 9 });
    assert.equal(restarted.get('tasks/parked').suspended.sessionId, 'session-parked', 'the suspended session stays resumable');
    assert.deepEqual(restarted.loadOutcomes.map(item => item.outcome).sort(), ['adopted', 'lost', 'process_alive', 'suspended']);
  });

  it('adopts the verified final response and resume evidence only for their own tasks', () => {
    let ledgerDir = path.join(tmpDir, 'adoption');
    let load = createLoadReconciler({ ledgerDir, runControlsDir: tmpDir });
    let resumeFailure = { sessionId: 'session-old', provider: 'codex', evidence: 'uncertain' };
    let response = 'RECOVERY_DECISION: {"runId":"earlier"}';
    let result = (id, entry) => {
      writeJson(path.join(ledgerDir, 'results', id + '.json'), { taskId: id, ...entry });
      return load(id, { status: 'running' }).task;
    };
    assert.deepEqual(result('failed', { status: 'error', result: { resumeFailure } }).resumeFailure, resumeFailure);
    let failure = { sessionId: 'main-original', outcome: { process: { code: 1 } } };
    let adopted = entry => result('main-error', { status: 'error', result: { ...failure, ...entry } }).confirmedExit;
    assert.deepEqual(adopted({}), { taskId: 'main-error', sessionId: 'main-original', code: 1 });
    assert.equal(adopted({ taskId: 'other' }), undefined);
    assert.equal(adopted({ softTimeout: true }), undefined);
    assert.equal(adopted({ outcome: { process: { code: null, signal: 'SIGTERM' } } }), undefined);
    assert.equal(adopted({ resumeFailure }), undefined);
    assert.equal(result('diagnosis', { status: 'done', result: { response } }).recoveryFinal, response);
    assert.equal(result('error', { status: 'done', error: 'lost', result: { response } }).recoveryFinal, undefined);
    assert.equal(result('stale', { taskId: 'other', status: 'done', result: { response } }).recoveryFinal, undefined);
    assert.equal(result('partial', { status: 'done', result: { response, softTimeout: true } }).recoveryFinal, undefined);
    for (let conflict of [{ signal: 'SIGTERM' }, { timeout: true }, { cancelled: true }, { error: 'lost' },
      { deliveryUnknown: true }, { routeViolation: true }, { taskId: 'different' }]) {
      let entry = result('disputed', { status: 'done', result: { response, ...conflict } });
      assert.equal(entry.recoveryFinal, undefined, JSON.stringify(conflict));
    }
  });

  it('expires finished cache records across restart while preserving work still in use', t => {
    let now = Date.now();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
    let options = {
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    };
    let expired = { status: 'done', completedAt: now - TASK_RECORD_TTL_MS };
    let recent = { status: 'error', completedAt: expired.completedAt + 100 };
    let original = new StateGraph(options);
    original.set('tasks', {
      old: expired,
      soft: { ...expired, softTimeout: true, pid: process.pid },
      pending: expired,
      noTime: { status: 'done' },
      recent,
      replaced: recent,
    }, 'test');
    original.set('workflowRuns/run', { status: 'running', taskIds: ['pending'] }, 'test');
    original.flush();
    let restarted = new StateGraph(options);
    restarted.load();
    assert.equal(restarted.get('tasks/old'), undefined);
    assert.deepEqual(restarted.get('tasks/soft'), { ...expired, softTimeout: true, pid: process.pid });
    assert.deepEqual(restarted.get('tasks/pending'), expired);
    assert.deepEqual(restarted.get('tasks/noTime'), { status: 'done' });
    restarted.set('tasks/replaced', { status: 'done', completedAt: now }, 'test');
    restarted.flush();
    t.mock.timers.tick(99);
    assert.deepEqual(restarted.get('tasks/recent'), recent);
    t.mock.timers.tick(1);
    assert.equal(restarted.get('tasks/recent'), undefined);
    assert.equal(restarted.get('tasks/replaced').completedAt, now);
    restarted.flush();
  });

  it('claims a new generation per backend start and fences the older one', () => {
    let identity = readBuildIdentity();
    assert.match(identity.commit ?? '', /^[0-9a-f]{40}$/);
    assert.ok(identity.version && Number.isInteger(identity.stateSchema));
    let stateDir = path.join(tmpDir, 'state');
    let first = claimGeneration({
      stateDir,
      identity,
    });
    let fence = createGenerationFence({
      stateDir,
      generation: first.generation,
    });
    assert.equal(fence.isCurrent(), true);
    assert.throws(() => claimGeneration({
      stateDir,
      identity,
      expected: 3,
    }), /Generation 3 was expected/);
    let second = claimGeneration({
      stateDir,
      identity,
      expected: 2,
    });
    assert.deepEqual([first.generation, second.generation], [1, 2]);
    assert.equal(readGeneration(stateDir).process.pid, process.pid, 'the generation records its process identity');
    assert.equal(fence.isCurrent(), false);
    assert.throws(() => fence.assertCurrent('write a tracker row'), error => error.code === 'generation_fenced');
  });

  it('drains: holds admission and intake, parks running tasks at their checkpoint and reports the counts', async () => {
    let harness = createBoardHarness();
    try {
      harness.sg.commit([
        {
          op: 'set',
          path: 'tasks/t1',
          value: {
            status: 'running',
            sessionId: 's1',
          },
        },
        {
          op: 'set',
          path: 'tasks/t2',
          value: {
            status: 'running',
            sessionId: 's2',
          },
        },
      ], 'test');
      let intake = [];
      let calls = [];
      let drain = createRuntimeDrain({
        stateGraph: harness.sg,
        pollMs: 5,
        intake: {
          pause: reason => intake.push(['pause', reason]),
          resume: () => intake.push(['resume']),
        },
        // The agent stops at its next tool call: the task ends with its suspension, the session kept.
        callPool: async (name, args) => {
          calls.push([name, args.task_id]);
          setTimeout(() => harness.sg.merge(`tasks/${args.task_id}`, {
            status: 'done',
            suspended: {
              at: Date.now(),
              reason: args.reason,
            },
          }), 20);
          return poolText({
            requested: true,
          });
        },
      });
      let draining = drain.drain({
        drainId: 'd1',
        reason: 'test handover',
        deadlineMs: 5_000,
      });
      assert.equal(admissionHold()?.drainId, 'd1', 'admission is held while the drain runs');
      harness.readyCard('c1');
      let admitted = await harness.service.drainWorkflowQueue(harness.service.ensureBoard().id, {});
      assert.equal(admitted.reason, 'runtime_drain', 'no new run starts during the drain');
      let record = await draining;
      assert.equal(record.outcome, 'drained');
      assert.deepEqual([record.counts.tasks, record.counts.suspendRequested, record.counts.suspended, record.counts.unsettled], [2, 2, 2, 0]);
      assert.deepEqual(calls.map(([name]) => name), ['suspend_task', 'suspend_task']);
      assert.equal(harness.sg.get('runtimeContinuity/drains/d1').outcome, 'drained', 'the drain is recorded durably');
      assert.deepEqual(intake.map(([kind]) => kind), ['pause']);
      await drain.release();
      assert.equal(admissionHold(), null);
      assert.deepEqual(intake.map(([kind]) => kind), ['pause', 'resume']);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('reports a task that misses the drain deadline as unsettled and kills nothing', async () => {
    let harness = createBoardHarness();
    try {
      harness.sg.commit([
        {
          op: 'set',
          path: 'tasks/slow',
          value: {
            status: 'running',
          },
        },
        { op: 'set', path: 'workflowRuns/slow', value: { id: 'slow', cardId: 'task', status: 'running', taskIds: ['slow'] } },
      ], 'test');
      let drain = createRuntimeDrain({
        stateGraph: harness.sg,
        pollMs: 5,
        callPool: async () => poolText({
          requested: true,
        }),
      });
      let record = await drain.drain({
        drainId: 'd2',
        reason: 'test',
        deadlineMs: 40,
      });
      assert.equal(record.outcome, 'deadline');
      assert.deepEqual(record.taskIds.unsettled, ['slow']);
      assert.equal(harness.sg.get('tasks/slow').status, 'running');
      assert.equal(harness.sg.get('workflowRuns/slow').suspension.drainId, 'd2');
      await drain.release();
      await drain.drain({ drainId: 'd3', reason: 'later request', deadlineMs: 40 });
      assert.equal(harness.sg.get('workflowRuns/slow').suspension.drainId, 'd3', 'a new drain replaces its own expired request');
      await drain.release();
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  describe('owner activation of a staged release', () => {
    let harness;
    let activation;
    let spawned;
    let drains;
    let stateDir;

    beforeEach(() => {
      stateDir = path.join(tmpDir, 'state');
      let releaseDir = path.join(tmpDir, 'release-b');
      writeJson(path.join(releaseDir, 'release.json'), {
        commit: CANDIDATE_SHA,
        version: '0.0.0-test',
        stateSchema: 1,
      });
      writeJson(path.join(releaseDir, 'src', 'node', 'server', 'backend.js'), {});
      claimGeneration({
        stateDir,
        identity: {
          commit: CURRENT_SHA,
          version: '0.0.0-test',
          stateSchema: 1,
          releaseDir: tmpDir,
        },
      });
      spawned = [];
      drains = [];
      harness = createBoardHarness({
        runtimeActivation: () => activation,
      });
      activation = createRuntimeActivation({
        stateDir,
        stateGraph: harness.sg,
        drain: {
          async drain(args) {
            drains.push(args.drainId);
            return {
              outcome: 'drained',
              startedAt: 0,
              settledAt: 1,
              counts: {},
              taskIds: {
                unsettled: [],
              },
            };
          },
          async release() {},
        },
        identity: () => ({
          commit: CURRENT_SHA,
          generation: 1,
          releaseDir: tmpDir,
          process: null,
        }),
        projectRoot: tmpDir,
        getPort: () => 49139,
        spawnActivator: id => spawned.push(id),
      });
      harness.readyCard('rel', {
        metadata: {
          runtimeCandidate: {
            commit: CANDIDATE_SHA,
            releaseDir,
          },
        },
      });
    });

    afterEach(async () => {
      await harness.close();
      harness.remove();
    });

    let controls = () => harness.service.ownerControls;
    let version = () => harness.service.getCard('rel').version;
    let apply = (params, extra = {}, context = {}) => controls().apply({
      cardId: 'rel',
      action: 'activate_runtime',
      commandId: extra.commandId ?? `activate-${Math.random()}`,
      expectedVersion: extra.expectedVersion ?? version(),
      params,
    }, context);

    it('starts once for the owner, bound to the candidate, the snapshot and the card revision', async () => {
      let preview = await controls().preview({
        cardId: 'rel',
        action: 'activate_runtime',
        params: {},
      }, {});
      assert.equal(preview.available, true);
      assert.equal(preview.snapshotId, `snap-g1-${CANDIDATE_SHA.slice(0, 12)}-v${version()}`);
      let params = {
        candidateSha: CANDIDATE_SHA,
        snapshotId: preview.snapshotId,
      };

      let stale = await apply(params, {
        expectedVersion: version() - 1,
      });
      assert.equal(stale.status, 'stale');
      let changed = await apply({
        ...params,
        candidateSha: 'c'.repeat(40),
      });
      assert.equal(changed.reason, 'candidate_changed');
      let staleSnapshot = await apply({
        ...params,
        snapshotId: 'snap-g1-old',
      });
      assert.deepEqual([staleSnapshot.ok, staleSnapshot.status], [false, 'stale_snapshot']);
      assert.equal(listActivations(stateDir).length, 0, 'a refused command records nothing');

      let started = await apply(params, {
        commandId: 'owner-click',
      });
      assert.equal(started.status, 'activation_started');
      let repeated = await apply(params, {
        commandId: 'owner-click',
      });
      assert.equal(repeated.status, 'duplicate', 'a repeated click applies once');
      let second = await apply(params);
      assert.match(second.reason, /^(activation_in_progress|already_requested)$/);
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(listActivations(stateDir).length, 1);
      assert.equal(drains.length, 1);
      assert.deepEqual(spawned, [started.detail], 'one activator for the one activation');
      let record = listActivations(stateDir)[0];
      assert.deepEqual([record.phase, record.candidate.commit, record.snapshotId, record.cardVersion], ['drained', CANDIDATE_SHA, params.snapshotId, version()]);
    });

    it('never activates for an agent, an MCP client or the tracker queue', async () => {
      let agent = derivePrincipal({
        channel: 'mcp',
        verifiedSlug: 'code-reviewer',
      });
      let refused = await apply({
        candidateSha: CANDIDATE_SHA,
      }, {}, {
        principal: agent,
      });
      assert.equal(refused.ok, false);
      assert.equal(refused.reason, 'not_permitted');
      for (let channel of ['mcp', 'daemon']) {
        assert.equal(evaluateIntent({
          type: 'runtime.activate',
        }, derivePrincipal({
          channel,
        })).ok, false, `${channel} cannot activate`);
      }
      assert.equal(evaluateIntent({
        type: 'runtime.activate',
      }, derivePrincipal({
        channel: 'loopback',
      })).ok, true, 'the person at the machine can');
      harness.sg.merge('workflowCards/rel', {
        columnId: 'done',
      });
      assert.equal(listActivations(stateDir).length, 0, 'a status change alone starts nothing');
      assert.deepEqual(spawned, []);
    });
  });
});
