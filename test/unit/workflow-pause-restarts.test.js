// A pause of the owner that outlives the worker uses up no automatic restarts.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { pauseTree, resumeTree } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal, daemonPrincipal } from '../../src/node/server/principal.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const HOUR_MS = 60 * 60 * 1000;
const PLAN = 'Plan: do the work.\nNEXT_STAGE: execute';
const REASON = 'Owner hold.';
let { pid: ENDED_PID } = spawnSync(process.execPath, ['-e', '']);

describe('owner pauses and automatic restarts', () => {
  let harness;

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  async function open({ shared = false, runCount = null } = {}) {
    harness = createBoardHarness();
    harness.service.updateWorkflowBoard({
      patch: {
        mode: 'autonomous',
        ...(runCount ? {
          automation: {
            rootConvergence: {
              runCount,
            },
          },
        } : {}),
      },
      actor: 'test',
      reason: 'test',
    });
    if (shared) {
      harness.sg.commit([{
        op: 'set',
        path: 'projects/site',
        value: {
          name: 'site',
          path: harness.dir,
          workingCopy: 'shared',
        },
      }], 'test');
    }
    harness.readyCard('work');
    if (!harness.runOf('work')) await harness.service.orchestrateWorkItem({ cardId: 'work', force: true });
  }

  let latest = () => harness.service.getRunsForCard('work').findLast(run => !run.id.startsWith('recovery-'));
  let metadata = () => harness.service.getCard('work').metadata;

  async function pass(tasks = new Map()) {
    let scope = { boardId: harness.board.id };
    await harness.service.reconcileWorkflowRuntimeTasks(scope, tasks, { drive: true });
    await harness.service.reconcileWorkflowRecovery(scope);
    await harness.service.reconcileWorkflowEscalations(scope);
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  let lostTasks = (run, completedAt = harness.clock.value) => new Map(run.taskIds.map(id => [id, {
    id,
    status: 'lost',
    pid: ENDED_PID,
    completedAt,
    continuity: {
      outcome: 'lost',
    },
  }]));

  async function pauseAcrossRestart() {
    let run = latest();
    await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: REASON });
    harness.clock.value += HOUR_MS;
    let tasks = lostTasks(run);
    await pass(tasks);
    harness.clock.value += HOUR_MS;
    harness.service.resumeWorkItem({ cardId: 'work', reason: REASON });
    await pass(tasks);
    await pass(tasks);
    assert.notEqual(latest().id, run.id, 'the work goes on in a new run');
    assert.equal(latest().status, 'running');
  }

  for (let [name, shared] of [['its own copy', false], ['a shared project copy', true]]) {
    it(`counts no resume and asks for no diagnosis on a card with ${name}`, async () => {
      await open({ shared });
      for (let pause = 0; pause < 5; pause += 1) await pauseAcrossRestart();
      assert.equal(metadata().resumeCount ?? 0, 0);
      assert.equal(metadata().runRecovery, undefined);
      assert.equal(metadata().orchestratorBlock, undefined);
    });
  }

  it('counts no resume after a pause of the tracker row', async () => {
    await open();
    let intake = { principal: daemonPrincipal() };
    for (let pause = 0; pause < 5; pause += 1) {
      let run = latest();
      await pauseTree(harness.service, 'work', REASON, intake);
      harness.clock.value += HOUR_MS;
      resumeTree(harness.service, 'work', REASON, intake);
      await pass(lostTasks(run, harness.clock.value - 1000));
      assert.notEqual(latest().id, run.id);
      assert.equal(metadata().resumeCount ?? 0, 0, `pause ${pause + 1}`);
    }
  });

  it('counts no resume when a person also pauses a run that an agent has paused', async () => {
    let agent = { principal: agentPrincipal({ slug: 'orchestrator' }) };
    await open();
    let run = latest();
    await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: 'Agent hold.' }, agent);
    let before = latest();
    harness.clock.value += 1000;
    await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: REASON });
    let { byPerson, ...suspension } = latest().suspension;
    assert.equal(byPerson, true);
    assert.deepEqual([suspension, latest().status], [before.suspension, before.status]);
    harness.service.resumeWorkItem({ cardId: 'work', reason: 'Agent hold.' }, agent);
    harness.clock.value += HOUR_MS;
    let tasks = lostTasks(run, harness.clock.value - 1000);
    harness.service.resumeWorkItem({ cardId: 'work', reason: REASON });
    await pass(tasks);
    assert.notEqual(latest().id, run.id);
    assert.equal(metadata().resumeCount ?? 0, 0);
  });

  it('uses up no attempt of a recovery turn', async () => {
    await open();
    await harness.finish('work', PLAN);
    await pass();
    await harness.finish('work', '', 'error');
    await pass();
    assert.equal(metadata().runRecovery.phase, 'diagnose');
    let { owner, runId } = metadata().runRecovery;
    for (let pause = 0; pause < 5; pause += 1) await pauseAcrossRestart();
    assert.equal(metadata().runRecovery.lostRuns ?? 0, 0);
    assert.deepEqual([metadata().runRecovery.owner, metadata().runRecovery.runId], [owner, runId]);
  });

  it('reaches no run limit by pauses at a safe checkpoint or across a restart', async () => {
    await open({ runCount: 3 });
    for (let pause = 0; pause < 5; pause += 1) {
      let run = latest();
      await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: REASON });
      await harness.suspend('work');
      harness.service.resumeWorkItem({ cardId: 'work', reason: REASON });
      await harness.suspend('work');
      await pass();
      assert.notEqual(latest().id, run.id, `pause ${pause + 1}: ${metadata().orchestratorBlock?.detail}`);
    }
    for (let pause = 0; pause < 5; pause += 1) await pauseAcrossRestart();
    assert.equal(metadata().orchestratorBlock, undefined);

    let card = harness.service.getCard('work');
    harness.sg.commit([{
      op: 'set',
      path: 'workflowCards/work',
      value: {
        ...card,
        metadata: {
          ...card.metadata,
          orchestratorBlock: {
            cause: 'root_convergence',
            detail: 'Run limit reached.',
            at: harness.clock.value,
          },
        },
      },
    }], 'test');
    await harness.service.reconcileTick.tickOnce();
    assert.equal(metadata().orchestratorBlock, undefined, 'a hold that only those runs caused ends');
  });

  it('still counts a worker that is lost without a pause or after its end', async () => {
    await open();
    await pass(lostTasks(latest()));
    assert.equal(metadata().resumeCount, 1);
    let run = latest();
    await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: REASON });
    harness.clock.value += HOUR_MS;
    harness.service.resumeWorkItem({ cardId: 'work', reason: REASON });
    harness.clock.value += 1000;
    await pass(lostTasks(run));
    assert.equal(metadata().resumeCount, 2);
  });

  it('counts a run that a pause of an agent ended', async () => {
    let agent = { principal: agentPrincipal({ slug: 'orchestrator' }) };
    await open({ runCount: 3 });
    for (let pause = 0; pause < 5; pause += 1) {
      await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: 'Agent hold.' }, agent);
      await harness.suspend('work');
      harness.service.resumeWorkItem({ cardId: 'work', reason: 'Agent hold.' }, agent);
      await harness.suspend('work');
      await pass();
    }
    assert.ok(metadata().rootDecision, 'the orchestrator decides at the run limit');
  });

  it('counts a worker lost in a pause of an agent, or in one whose record names nobody', async () => {
    for (let principal of [agentPrincipal({ slug: 'orchestrator' }), null]) {
      await open();
      let run = latest();
      await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: REASON }, principal ? { principal } : {});
      if (!principal) {
        let stored = harness.sg.get(`workflowRuns/${run.id}`);
        let { byPerson, ...suspension } = stored.suspension;
        assert.equal(byPerson, true);
        harness.sg.commit([{ op: 'set', path: `workflowRuns/${run.id}`, value: { ...stored, suspension } }], 'test');
      }
      harness.clock.value += HOUR_MS;
      let tasks = lostTasks(run);
      harness.service.resumeWorkItem({ cardId: 'work', reason: REASON });
      await pass(tasks);
      assert.equal(metadata().resumeCount, 1);
      if (principal) {
        await harness.close();
        harness.remove();
      }
    }
  });

  describe('a worker without a recorded end', () => {
    // It was last heard `before` ms before the pause and is missed `after` ms after its end.
    async function resumesOf({ before, after }) {
      await open();
      let run = latest();
      let seenAt = harness.clock.value;
      harness.clock.value += before;
      await harness.service.controlWorkItem({ cardId: 'work', action: 'pause', reason: REASON });
      harness.clock.value += HOUR_MS;
      harness.service.resumeWorkItem({ cardId: 'work', reason: REASON });
      harness.clock.value += after;
      let tasks = lostTasks(run);
      for (let task of tasks.values()) {
        delete task.completedAt;
        task.lastEventAt = seenAt;
        task.updatedAt = seenAt;
      }
      await pass(tasks);
      assert.notEqual(latest().id, run.id);
      return metadata().resumeCount ?? 0;
    }

    for (let [name, times, resumes] of [
      ['ended in the pause', { before: 60_000, after: 60_000 }, 0],
      ['was silent long before the pause', { before: HOUR_MS, after: 60_000 }, 1],
      ['is missed long after the pause', { before: 60_000, after: HOUR_MS }, 1],
    ]) {
      it(`${resumes ? 'counts' : 'does not count'} when it ${name}`, async () => {
        assert.equal(await resumesOf(times), resumes);
      });
    }
  });
});
