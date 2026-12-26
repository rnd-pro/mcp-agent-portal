import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { createLoadReconciler } from '../../src/node/runtime-continuity/load-reconcile.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';

const HOUR_MS = 60 * 60 * 1000;

// A stop that Agent Pool does not confirm keeps the run live: its processes are recorded, a card with
// such a run starts no new work, and the run settles only when the recorded processes have ended.
describe('unconfirmed workflow stop', () => {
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

  function stopAnswers(stop) {
    let requestFromChild = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (['finish_task', 'cancel_task'].includes(payload?.name)) {
        return {
          content: [{ type: 'text', text: JSON.stringify(stop) }],
          structuredContent: { stop },
        };
      }
      return requestFromChild(server, method, payload, timeout);
    };
  }

  async function runningCard(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: do the work.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let run = harness.runOf(cardId);
    assert.ok(run.taskIds.length > 0, 'the execute run has a task');
    return run;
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
    return { child, identity: { pid: identity.pid, startedAt: identity.startedAt, name: identity.name, state: 'alive' } };
  }

  function runsOf(cardId) {
    return Object.values(harness.sg.get('workflowRuns') ?? {}).filter(item => item.cardId === cardId).length;
  }

  function silentTasks(run) {
    return new Map(run.taskIds.map(taskId => [taskId, { id: taskId, status: 'running' }]));
  }

  async function stopUnconfirmed(cardId, processes) {
    stopAnswers({ ended: false, reason: 'the process did not exit within the wait', processes });
    let result = await harness.service.controlWorkItem({ cardId, action: 'stop', reason: 'Stopped by the owner.' });
    assert.equal(result.stopUnconfirmed, true);
    return result;
  }

  it('keeps a pause from touching an unconfirmed stop and refuses new work beside it', async () => {
    harness = createBoardHarness();
    let run = await runningCard('u-pause');
    let { identity } = await spawnChild();
    await stopUnconfirmed('u-pause', [identity]);
    let before = harness.runOf('u-pause');
    await harness.service.controlWorkItem({ cardId: 'u-pause', action: 'pause', reason: 'Paused by the owner.' });
    let after = harness.runOf('u-pause');
    assert.equal(after.status, before.status);
    assert.deepEqual(after.stopRequest, before.stopRequest);
    assert.equal(after.id, run.id);
  });

  it('keeps a live run live while its stop is unconfirmed, even far beyond the staleness window', async () => {
    harness = createBoardHarness();
    let run = await runningCard('u-live');
    let { child, identity } = await spawnChild();
    await stopUnconfirmed('u-live', [identity]);
    let runsBefore = runsOf('u-live');
    harness.clock.value += 4 * HOUR_MS;
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, silentTasks(run));
    let kept = harness.runOf('u-live');
    assert.equal(child.exitCode, null, 'the recorded process is still alive');
    assert.equal(kept.status, run.status === 'requested' ? 'requested' : 'running');
    assert.equal(kept.stopRequest?.state, 'unconfirmed');
    assert.equal(kept.error ?? null, null);
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, kept.status);
    assert.equal(runsOf('u-live'), runsBefore, 'no new run is started');
  });

  it('holds a run that a restart found cancelled without proof, until its process ended', async () => {
    harness = createBoardHarness();
    let run = await runningCard('u-restart');
    let { child, identity } = await spawnChild();
    stopAnswers({ ended: false, reason: 'process_alive_or_unknown', processes: [identity] });
    let ledgerDir = path.join(harness.dir, 'ledger');
    fs.mkdirSync(path.join(ledgerDir, 'results'), { recursive: true });
    let adopted = new Map(run.taskIds.map(taskId => {
      fs.writeFileSync(path.join(ledgerDir, 'results', `${taskId}.json`), JSON.stringify({
        taskId,
        status: 'cancelled',
        error: 'The task was stopped on request (finish_task).',
        completedAt: 5,
        result: {
          exitCode: null,
          stop: {
            ended: false,
            reason: 'not_confirmed',
            processes: [],
          },
        },
      }));
      let { task } = createLoadReconciler({
        ledgerDir,
        runControlsDir: harness.dir,
      })(taskId, { id: taskId, status: 'running', pid: child.pid });
      assert.equal(task.status, 'cancelled');
      return [taskId, task];
    }));
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, adopted);
    assert.equal(harness.runOf('u-restart').stopRequest?.state, 'unconfirmed');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, adopted);
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, 'cancelled');
  });

  it('settles the run as stopped and clears the blocker and lease once the recorded process ended', async () => {
    harness = createBoardHarness();
    let run = await runningCard('u-ended');
    let { child, identity } = await spawnChild();
    await stopUnconfirmed('u-ended', [identity]);
    child.kill('SIGKILL');
    await once(child, 'exit');
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, silentTasks(run));
    let settled = harness.runOf('u-ended');
    let card = harness.sg.get('workflowCards/u-ended');
    assert.equal(settled.status, 'stopped');
    assert.equal(settled.stopRequest, null);
    assert.equal(card.blockers.some(item => item.startsWith('Stop requested, not confirmed by Agent Pool:')), false);
    assert.equal(harness.sg.get('workflowLeases/u-ended') ?? null, null);
    let writesBefore = JSON.stringify(harness.sg.get('workflowRuns'));
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, silentTasks(run));
    assert.equal(JSON.stringify(harness.sg.get('workflowRuns')), writesBefore, 'a second pass changes nothing');
  });

  it('removes the stop blocker only when no unconfirmed stop is left', async () => {
    harness = createBoardHarness();
    let run = await runningCard('u-left');
    let { identity } = await spawnChild();
    await stopUnconfirmed('u-left', [identity]);
    harness.sg.merge('workflowCards/u-left', { blockers: [...harness.sg.get('workflowCards/u-left').blockers, 'Waits for a key.'] }, 'test');
    let pass = () => harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, silentTasks(run));
    let blockers = () => harness.sg.get('workflowCards/u-left').blockers;
    await pass();
    assert.equal(blockers().length, 2, 'the stop is still unconfirmed');
    // Another version of the Portal settled the run and did not know the blocker.
    harness.sg.merge(`workflowRuns/${run.id}`, { status: 'stopped', stopRequest: null, completedAt: harness.clock.value }, 'test');
    await pass();
    assert.deepEqual(blockers(), ['Waits for a key.']);
  });

  it('refuses a forced orchestration beside an unconfirmed stop and starts no run', async () => {
    harness = createBoardHarness();
    await runningCard('u-force');
    let { identity } = await spawnChild();
    await stopUnconfirmed('u-force', [identity]);
    let runCount = runsOf('u-force');
    await assert.rejects(
      harness.service.orchestrateWorkItem({ cardId: 'u-force', force: true }),
      /the stop of run .* is not confirmed/,
    );
    assert.equal(runsOf('u-force'), runCount);
  });

  it('clears a stop on a card whose later stop is confirmed, with its blocker and lease', async () => {
    harness = createBoardHarness();
    await runningCard('u-confirm');
    let { identity } = await spawnChild();
    await stopUnconfirmed('u-confirm', [identity]);
    stopAnswers({ ended: true, reason: null, processes: [] });
    let result = await harness.service.controlWorkItem({ cardId: 'u-confirm', action: 'stop', reason: 'Stopped by the owner.' });
    assert.equal(result.stopUnconfirmed, false);
    let run = harness.runOf('u-confirm');
    assert.equal(run.stopRequest ?? null, null);
    assert.equal(harness.sg.get('workflowCards/u-confirm').blockers.some(item => item.startsWith('Stop requested')), false);
    assert.equal(harness.sg.get('workflowLeases/u-confirm') ?? null, null);
  });
});
