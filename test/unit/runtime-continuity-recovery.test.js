import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { TASK_RECORD_TTL_MS } from '../../src/node/proxy/task-record-purge.js';
import { createLoadReconciler } from '../../src/node/runtime-continuity/load-reconcile.js';
import {
  claimGeneration,
  completeClaim,
  createGenerationFence,
  readGeneration,
} from '../../src/node/runtime-continuity/generation.js';
import { readBuildIdentity } from '../../src/node/runtime-continuity/build-identity.js';
import {
  attachRuntimeContinuity,
  claimRuntimeGeneration,
} from '../../src/node/runtime-continuity/runtime-continuity.js';
import { createRuntimeContinuityRoutes } from '../../src/node/server/routes/runtime-continuity-routes.js';
import { signalDesktopHandover } from '../../src/node/orchestration/runtime-signals.js';
import { createOrchestratorInboxes } from '../../src/node/orchestration/orchestrator-inbox.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';

const CURRENT_SHA = 'a'.repeat(40);
const CANDIDATE_SHA = 'b'.repeat(40);

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
  });
  fs.writeFileSync(file, JSON.stringify(value));
}

describe('runtime recovery', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-recovery-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('reports failed health and refuses activation when the generation record is damaged', async (t) => {
    let stateDir = path.join(tmpDir, 'state');
    let previousStateDir = process.env.PORTAL_STATE_DIR;
    process.env.PORTAL_STATE_DIR = stateDir;
    t.after(() => {
      if (previousStateDir === undefined) delete process.env.PORTAL_STATE_DIR;
      else process.env.PORTAL_STATE_DIR = previousStateDir;
    });
    claimRuntimeGeneration();
    let generationFile = path.join(stateDir, 'runtime-continuity', 'generation.json');
    fs.writeFileSync(generationFile, '{broken');
    let cards = {};
    let service = attachRuntimeContinuity({
      stateGraph: {
        version: 0,
        get: key => key === 'workflowCards' ? cards : {},
      },
      proxyManager: { servers: new Map() },
      projectRoot: tmpDir,
      getPort: () => null,
    });
    t.after(() => service.stop());
    let route = createRuntimeContinuityRoutes()['GET /api/runtime/continuity'];
    let readStatus = async () => {
      let body;
      await route({}, {
        writeHead() {},
        end(chunk) { body = JSON.parse(chunk); },
      });
      return body;
    };
    let empty = await readStatus();
    assert.equal(empty.health.ok, false);
    assert.ok(empty.identity.version);
    assert.ok(empty.health.checks.some(check => check.name === 'generation' && check.state === 'failed'));
    assert.deepEqual(empty.candidates, []);
    cards.rel = {
      id: 'rel',
      version: 1,
      metadata: {
        runtimeCandidate: {
          commit: CANDIDATE_SHA,
          releaseDir: tmpDir,
        },
      },
    };
    let populated = await readStatus();
    assert.equal(populated.identity.commit, empty.identity.commit);
    assert.equal(populated.candidates[0].refusal.reason, 'previous_runtime_unrecoverable');
    assert.equal(service.activation.refusal(cards.rel.metadata.runtimeCandidate).reason, 'previous_runtime_unrecoverable');
    assert.equal(service.activation.start({}).reason, 'previous_runtime_unrecoverable');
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
    let releaseDir = path.join(tmpDir, 'release');
    writeJson(path.join(releaseDir, 'package.json'), { version: '1.0.0' });
    writeJson(path.join(releaseDir, 'release.json'), {
      commit: CURRENT_SHA,
      version: '1.0.0',
      stateSchema: 1,
    });
    let identity = readBuildIdentity(releaseDir);
    assert.equal(identity.commit, CURRENT_SHA);
    assert.equal(identity.version, '1.0.0');
    assert.equal(identity.stateSchema, 1);
    let stateDir = path.join(tmpDir, 'state');
    let first = claimGeneration({
      stateDir,
      identity,
      activationId: 'activation-1',
    });
    assert.equal(first.commit, CURRENT_SHA);
    assert.equal(readGeneration(stateDir).activationId, 'activation-1');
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
    let processIdentity = {
      pid: process.pid,
      startedAt: 1000,
      name: 'fixture-backend',
    };
    completeClaim(stateDir, second, () => processIdentity);
    assert.deepEqual(readGeneration(stateDir).process, processIdentity);
    assert.equal(fence.isCurrent(), false);
    assert.throws(() => fence.assertCurrent('write a tracker row'), error => error.code === 'generation_fenced');
  });

});
