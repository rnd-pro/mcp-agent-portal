import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';

const HOUR_MS = 60 * 60 * 1000;

// A run that goes silent while its recorded processes may still run keeps its worker processes, gets no error or
// resume, and gets no second process until those processes are proven ended.
describe('lost run with unproven process end', () => {
  let harness;
  let children = [];

  afterEach(async () => {
    for (let child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
    children = [];
    await harness.close();
    harness.remove();
  });

  function answerTaskEnd(answer) {
    let calls = [];
    let requestFromChild = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (['finish_task', 'cancel_task'].includes(payload?.name)) {
        calls.push(payload.name);
        return answer(payload.name);
      }
      return requestFromChild(server, method, payload, timeout);
    };
    return calls;
  }

  async function runningCard(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: do the work.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let run = harness.runOf(cardId);
    assert.ok(run.taskIds.length > 0, 'the execute run has a task');
    harness.sg.commit([{
      op: 'set',
      path: `workflowRuns/${run.id}`,
      value: { ...run, routing: { ...run.routing, limits: { ...(run.routing?.limits ?? {}), hardSeconds: 60 } } },
    }]);
    return harness.runOf(cardId);
  }

  async function spawnChild() {
    let child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(child);
    let identity = null;
    for (let attempt = 0; attempt < 50 && !identity; attempt += 1) {
      identity = readProcessIdentity(child.pid);
      if (!identity) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(identity, 'the child process has a recorded identity');
    return child;
  }

  async function endedChild(child) {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }

  function taskRecords(run, pid, status = 'running') {
    return new Map(run.taskIds.map(taskId => [taskId, { id: taskId, status, pid }]));
  }

  function runsOf(cardId) {
    return Object.values(harness.sg.get('workflowRuns') ?? {}).filter(item => item.cardId === cardId).length;
  }

  function silentPass(tasks, { drive = false } = {}) {
    return harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, tasks, { drive });
  }

  it('keeps a silent run live with an open lost request while its recorded process lives', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-live');
    let child = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    let statusBefore = run.status;
    let runCount = runsOf('lost-live');
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(taskRecords(run, child.pid));
    let kept = harness.runOf('lost-live');
    assert.equal(child.exitCode, null, 'the recorded process is still alive');
    assert.equal(kept.status, statusBefore, 'the run keeps its status');
    assert.equal(kept.error ?? null, null, 'no error is recorded');
    assert.equal(kept.stopRequest?.action, 'lost');
    assert.equal(kept.stopRequest?.state, 'unconfirmed');
    assert.equal(runsOf('lost-live'), runCount, 'no new run is started');
    await assert.rejects(
      harness.service.orchestrateWorkItem({ cardId: 'lost-live', force: true }),
      /the stop of run .* is not confirmed/,
    );
  });

  it('gives the lost run an error and one resume once its recorded process has ended', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-ended');
    let child = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(taskRecords(run, child.pid));
    await endedChild(child);
    await silentPass(taskRecords(run, child.pid));
    let settled = harness.runOf('lost-ended');
    let card = harness.sg.get('workflowCards/lost-ended');
    assert.equal(settled.status, 'error');
    assert.equal(settled.lostReason, 'quiet');
    assert.equal(settled.stopRequest ?? null, null);
    assert.equal(card.blockers.some(item => item.startsWith('Stop requested, not confirmed by Agent Pool:')), false);
    let runCount = runsOf('lost-ended');
    await harness.service.orchestrateWorkItem({ cardId: 'lost-ended', force: true });
    assert.equal(runsOf('lost-ended'), runCount + 1, 'exactly one resume run is started');
  });

  it('asks Agent Pool to end a silent run at most three times and starts nothing else', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-calls');
    let child = await spawnChild();
    let calls = answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    let runCount = runsOf('lost-calls');
    harness.clock.value += 10 * HOUR_MS;
    for (let pass = 0; pass < 5; pass += 1) {
      if (pass > 0) harness.clock.value += 61_000;
      await silentPass(taskRecords(run, child.pid), { drive: true });
    }
    assert.deepEqual(calls.filter(name => name === 'cancel_task'), ['cancel_task', 'cancel_task', 'cancel_task']);
    assert.equal(harness.runOf('lost-calls').stopRequest?.calls, 3);
    assert.equal(harness.runOf('lost-calls').stopRequest?.state, 'unconfirmed');
    assert.equal(runsOf('lost-calls'), runCount, 'no new run is started');
    await endedChild(child);
  });

  it('keeps a run whose task record vanished live while its remembered process still lives', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-vanished');
    let child = await spawnChild();
    let calls = answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    let runCount = runsOf('lost-vanished');
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(taskRecords(run, child.pid));
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(new Map());
    let kept = harness.runOf('lost-vanished');
    assert.equal(child.exitCode, null, 'the recorded process is still alive');
    assert.equal(kept.status === 'error', false, 'the run is not turned into an error');
    assert.equal(kept.error ?? null, null, 'no error is recorded');
    assert.equal(kept.stopRequest?.action, 'lost');
    assert.equal(kept.stopRequest?.state, 'unconfirmed');
    assert.equal(runsOf('lost-vanished'), runCount, 'no second run is started');
    assert.ok(calls.length <= 3, 'Agent Pool is asked at most three times');
    await endedChild(child);
  });

  it('proves the end from the remembered processes after the task record disappears', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-memory');
    let child = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(taskRecords(run, child.pid));
    await silentPass(new Map());
    let kept = harness.runOf('lost-memory');
    assert.equal(kept.status, run.status === 'requested' ? 'requested' : 'running', 'the run stays live while the child lives');
    assert.equal(kept.stopRequest?.state, 'unconfirmed');
    assert.equal(kept.error ?? null, null);
    await endedChild(child);
    await silentPass(new Map());
    assert.equal(harness.runOf('lost-memory').status, 'error');
  });

  it('ends with the real result when a result arrives with an open lost request and the process ended', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-result');
    let child = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(taskRecords(run, child.pid));
    await endedChild(child);
    await harness.finish('lost-result', 'Result of the work.');
    let settled = harness.runOf('lost-result');
    assert.equal(settled.status, 'completed');
    assert.equal(settled.lostReason ?? null, null);
    assert.equal(settled.stopRequest ?? null, null);
  });

  it('holds a run whose task was marked lost after a restart while its recorded process lives', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-restart');
    let child = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    let runCount = runsOf('lost-restart');
    await silentPass(taskRecords(run, child.pid));
    for (let pass = 0; pass < 3; pass += 1) {
      await silentPass(taskRecords(run, child.pid, 'lost'));
    }
    let kept = harness.runOf('lost-restart');
    assert.equal(child.exitCode, null, 'the recorded process is still alive');
    assert.notEqual(kept.status, 'error', 'the run is not turned into an error');
    assert.equal(kept.stopRequest?.action, 'lost');
    assert.equal(kept.stopRequest?.state, 'unconfirmed');
    assert.equal(runsOf('lost-restart'), runCount, 'no new run is started');
    await endedChild(child);
    await silentPass(taskRecords(run, child.pid, 'lost'));
    assert.equal(harness.runOf('lost-restart').status, 'error', 'the ended run gets its error once');
    assert.equal(harness.runOf('lost-restart').stopRequest ?? null, null);
    await harness.service.orchestrateWorkItem({ cardId: 'lost-restart', force: true });
    assert.equal(runsOf('lost-restart'), runCount + 1, 'exactly one resume run is started');
  });

  it('holds a lost run whose resume limit is used up while its recorded process lives', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-exhausted');
    let child = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    let card = harness.sg.get('workflowCards/lost-exhausted');
    harness.sg.commit([{
      op: 'set',
      path: 'workflowCards/lost-exhausted',
      value: { ...card, metadata: { ...card.metadata, resumeCount: 99 } },
    }]);
    let runCount = runsOf('lost-exhausted');
    await silentPass(taskRecords(run, child.pid));
    for (let pass = 0; pass < 3; pass += 1) {
      await silentPass(taskRecords(run, child.pid, 'lost'));
    }
    assert.equal(child.exitCode, null, 'the recorded process is still alive');
    assert.equal(harness.runOf('lost-exhausted').stopRequest?.state, 'unconfirmed');
    assert.equal(runsOf('lost-exhausted'), runCount, 'no new run and no handover while the process lives');
    await endedChild(child);
  });

  it('holds a run whose second process lives after the first one ended and its record is gone', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-second');
    let first = await spawnChild();
    let second = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    let runCount = runsOf('lost-second');
    await silentPass(taskRecords(run, first.pid));
    await silentPass(new Map(run.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'running',
      pid: first.pid,
      trackedChildren: [{ pid: second.pid }],
    }])));
    await endedChild(first);
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(new Map());
    let kept = harness.runOf('lost-second');
    assert.equal(second.exitCode, null, 'the second process is still alive');
    assert.equal(kept.stopRequest?.state, 'unconfirmed', 'the second process keeps the run unproven');
    assert.notEqual(kept.status, 'error');
    assert.equal(runsOf('lost-second'), runCount, 'no second run is started');
    await endedChild(second);
    await silentPass(new Map());
    assert.equal(harness.runOf('lost-second').status, 'error', 'the run is resumed once both processes ended');
  });

  it('holds a run linked to a task whose record and process are both unknown', async () => {
    harness = createBoardHarness();
    await runningCard('lost-unknown');
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    let runCount = runsOf('lost-unknown');
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(new Map());
    let kept = harness.runOf('lost-unknown');
    assert.equal(kept.stopRequest?.action, 'lost');
    assert.equal(kept.stopRequest?.state, 'unconfirmed');
    assert.notEqual(kept.status, 'error');
    assert.equal(runsOf('lost-unknown'), runCount, 'no second run is started');
  });

  it('does not hold a linked run whose task is still queued and never started a process', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-queued');
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(taskRecords(run, undefined, 'queued'));
    let kept = harness.runOf('lost-queued');
    assert.equal(kept.stopRequest ?? null, null, 'no stop is requested for a run that never started');
    assert.notEqual(kept.status, 'error');
  });

  it('holds a run whose main process exited while a member of its process group lives', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-group');
    let leader = spawn(process.execPath, ['-e', "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).unref(); setTimeout(() => {}, 2000);"], { stdio: 'ignore', detached: true });
    try {
      for (let attempt = 0; attempt < 50 && !readProcessIdentity(leader.pid); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(readProcessIdentity(leader.pid), 'the leader process has a recorded identity');
      answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } }));
      let runCount = runsOf('lost-group');
      await silentPass(taskRecords(run, leader.pid));
      if (leader.exitCode === null && leader.signalCode === null) await once(leader, 'exit');
      harness.clock.value += 10 * HOUR_MS;
      await silentPass(taskRecords(run, leader.pid));
      let kept = harness.runOf('lost-group');
      assert.equal(kept.stopRequest?.state, 'unconfirmed', 'the group member keeps the run unproven');
      assert.notEqual(kept.status, 'error');
      assert.equal(runsOf('lost-group'), runCount, 'no second run is started');
    } finally {
      try {
        process.kill(-leader.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    }
  });

  // Audit finding 2 (round 6): when Agent Pool's own end call ends the process, the task is `cancelled`, not lost. The
  // run is then the orchestrator's decision: no error, no resume, no lost reason.
  it('ends a run whose task Agent Pool cancelled as cancelled, not as lost, and starts nothing beside it', async () => {
    harness = createBoardHarness();
    let run = await runningCard('lost-pool-cancel');
    let child = await spawnChild();
    answerTaskEnd(() => ({ content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: true, reason: null, processes: [] } } }));
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(taskRecords(run, child.pid));
    assert.equal(harness.runOf('lost-pool-cancel').stopRequest?.state, 'unconfirmed', 'the run is held while the process lives');
    await endedChild(child);
    let runCount = runsOf('lost-pool-cancel');
    await silentPass(taskRecords(run, child.pid, 'cancelled'), { drive: true });
    let ended = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(ended.status, 'cancelled', 'the run ends as cancelled');
    assert.equal(ended.lostReason ?? null, null, 'no lost reason is recorded');
    assert.equal(ended.stopRequest ?? null, null, 'no stop request is left open');
    let card = harness.sg.get('workflowCards/lost-pool-cancel');
    assert.ok(card.recoveryFlags.includes('needs_audit'), 'the card needs an audit');
    assert.equal(card.metadata.escalation?.kind, 'needs_decision', 'the orchestrator decides');
    assert.equal(runsOf('lost-pool-cancel'), runCount, 'no run starts beside the ended one without a decision');
  });

  // A cancel confirmed on card B while the end call for card A is pending must not be overwritten by the stale copy
  // of B that the pass collected before its awaits.
  it('keeps a run cancelled and confirmed during another run end call, and starts no work for it', async () => {
    harness = createBoardHarness();
    let runA = await runningCard('lost-race-a');
    let runB = await runningCard('lost-race-b');
    let childA = await spawnChild();
    let childB = await spawnChild();
    let tasksA = taskRecords(runA, childA.pid);
    let tasksB = taskRecords(runB, childB.pid);
    let tasks = new Map([...tasksA, ...tasksB]);
    let original = harness.pool.proxy.requestFromChild;
    let calls = [];
    let raced = false;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (payload?.name !== 'cancel_task') return original(server, method, payload, timeout);
      let taskId = payload.arguments.task_id;
      calls.push(taskId);
      if (taskId === runA.taskIds[0] && !raced) {
        raced = true;
        let current = harness.sg.get(`workflowRuns/${runB.id}`);
        harness.sg.commit([{
          op: 'set',
          path: `workflowRuns/${runB.id}`,
          value: { ...current, status: 'cancelled', stopRequest: null },
        }]);
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } };
    };
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(tasks);
    let runCountB = runsOf('lost-race-b');
    harness.clock.value += 61_000;
    await silentPass(tasks, { drive: true });
    assert.equal(raced, true, 'the cancel of card B was confirmed during the end call of card A');
    let settledB = harness.sg.get(`workflowRuns/${runB.id}`);
    assert.equal(settledB.status, 'cancelled', 'card B stays cancelled');
    assert.equal(settledB.stopRequest ?? null, null, 'the confirmed stop is not reopened');
    assert.equal(calls.includes(runB.taskIds[0]), false, 'Agent Pool is not asked to end card B again');
    assert.equal(runsOf('lost-race-b'), runCountB, 'no new run starts for card B');
    await endedChild(childA);
    harness.clock.value += 61_000;
    await silentPass(new Map(tasksA), { drive: true });
    let settledA = harness.sg.get(`workflowRuns/${runA.id}`);
    assert.equal(settledA.status, 'error', 'card A is handled as before');
    assert.equal(settledA.lostReason, 'quiet');
    assert.equal(harness.sg.get(`workflowRuns/${runB.id}`).status, 'cancelled', 'card B stays cancelled after the later passes');
    assert.equal(runsOf('lost-race-b'), runCountB, 'no run starts for card B after the later passes');
    await endedChild(childB);
  });
});
