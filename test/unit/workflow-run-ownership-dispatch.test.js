import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRunOwnershipFixture, MINUTE } from './support/workflow-run-ownership-fixture.js';

describe('workflow run ownership dispatch', () => {
  const fx = createRunOwnershipFixture();

  beforeEach(() => fx.setup());
  afterEach(() => fx.teardown());

  describe('false run loss', () => {
    beforeEach(() => {
      fx.now = 100 * MINUTE;
      fx.plantCard('exec-card');
    });

    it('records a run as lost with reason exited when its worker process has exited', async () => {
      let silentSince = fx.now - 11 * MINUTE;
      fx.plantRun('exec-card', 'run-dead', {
        taskIds: ['task-dead'],
        startedAt: silentSince,
        updatedAt: silentSince,
      });

      await fx.reconcile(fx.runtimeTasks([{
        id: 'task-dead',
        pid: fx.deadPid(),
        startedAt: silentSince,
        lastEventAt: silentSince,
      }]));

      assert.equal(fx.runOf('run-dead').status, 'error');
      assert.equal(fx.runOf('run-dead').lostReason, 'exited');
    });

    it('does not mark a run lost while its worker process is alive and inside the ceiling', async () => {
      let silentSince = fx.now - 16 * MINUTE;
      fx.plantRun('exec-card', 'run-alive', {
        taskIds: ['task-alive'],
        startedAt: silentSince,
        updatedAt: silentSince,
        routing: {
          limits: {
            hardSeconds: 600,
          },
        },
      });

      await fx.reconcile(fx.runtimeTasks([{
        id: 'task-alive',
        pid: process.pid,
        startedAt: silentSince,
        lastEventAt: silentSince,
      }]));

      assert.equal(fx.runOf('run-alive').status, 'running');
      assert.equal(fx.runOf('run-alive').lostReason ?? null, null);
    });

    it('records a live worker as lost with reason quiet only past its route ceiling', async () => {
      let silentSince = fx.now - 31 * MINUTE;
      fx.plantRun('exec-card', 'run-quiet', {
        taskIds: ['task-quiet'],
        startedAt: silentSince,
        updatedAt: silentSince,
        routing: {
          limits: {
            hardSeconds: 600,
          },
        },
      });

      await fx.reconcile(fx.runtimeTasks([{
        id: 'task-quiet',
        pid: process.pid,
        startedAt: silentSince,
        lastEventAt: silentSince,
      }]));

      assert.equal(fx.runOf('run-quiet').status, 'error');
      assert.equal(fx.runOf('run-quiet').lostReason, 'quiet');
    });

    it('keeps a live worker whose route records no hard limit: Agent Pool ends it, not the board', async () => {
      let silentSince = fx.now - 90 * MINUTE;
      fx.plantRun('exec-card', 'run-unbounded', {
        taskIds: ['task-unbounded'],
        startedAt: silentSince,
        updatedAt: silentSince,
      });

      await fx.reconcile(fx.runtimeTasks([{
        id: 'task-unbounded',
        pid: process.pid,
        startedAt: silentSince,
        lastEventAt: silentSince,
      }]));

      assert.equal(fx.runOf('run-unbounded').status, 'running');
    });
  });

  describe('one executor per worktree', () => {
    beforeEach(() => {
      fx.now = 100 * MINUTE;
      fx.plantCard('worktree-card');
      fx.plantRun('worktree-card', 'run-prior', {
        status: 'error',
        taskIds: ['task-prior'],
        startedAt: fx.now,
        updatedAt: fx.now,
        stage: 'execute',
      });
    });

    it('holds a new execute dispatch while the previous worker still runs on the card', async () => {
      fx.sg.commit([
        {
          op: 'set',
          path: 'tasks/task-prior',
          value: {
            id: 'task-prior',
            status: 'running',
            pid: process.pid,
            startedAt: fx.now,
            lastEventAt: fx.now,
          },
        },
      ], 'test:plant-task');

      await assert.rejects(
        fx.service.orchestrateWorkItem({
          cardId: 'worktree-card',
          delegate: false,
        }, {}),
        error => error.admissionTransient === true && /live executor/.test(error.message),
      );
      let runs = Object.values(fx.sg.get('workflowRuns') ?? {}).filter(run => run.cardId === 'worktree-card');
      assert.equal(runs.length, 1, 'no second run was started');
    });
  });

  describe('finish decision', () => {
    it('refuses an execute dispatch on a card with a recorded commit decision', async () => {
      fx.plantCard('finished', {
        metadata: {
          commitDecision: {
            decision: 'committed',
            commits: ['abc'],
            runId: 'run-x',
            at: fx.now,
          },
        },
      });

      await assert.rejects(
        fx.service.orchestrateWorkItem({
          cardId: 'finished',
          delegate: false,
        }, {}),
        error => /recorded commit decision/.test(error.message),
      );
    });
  });
});
