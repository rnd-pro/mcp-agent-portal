import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID, normalizeWorkflowEscalationState } from '../../src/iso/workflow-board.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { createRunOwnershipFixture } from './support/workflow-run-ownership-fixture.js';

describe('workflow run ownership re-audit and wakes', () => {
  const fx = createRunOwnershipFixture();

  beforeEach(() => fx.setup());
  afterEach(() => fx.teardown());

  describe('stale audit escalation', () => {
    const STALE_DETAIL = 'commit_review refused: the artifacts changed after the audit (rev-1 -> rev-2)';

    it('starts the audit of a held card instead of re-executing it', async () => {
      let wtPath = path.join(fx.tmpDir, 'worktrees', 'stale-card');
      fx.plantAuditedCard('stale-card', wtPath);
      await fx.drive();
      fx.sg.commit([
        {
          op: 'set',
          path: 'workflowCards/stale-card',
          value: {
            ...fx.service.getCard('stale-card'),
            metadata: {
              ...fx.service.getCard('stale-card').metadata,
              escalation: normalizeWorkflowEscalationState({
                kind: 'insufficient_permission',
                attemptCount: 0,
                lastEscalation: {
                  kind: 'insufficient_permission',
                  detail: STALE_DETAIL,
                  at: fx.now,
                },
                firstAt: fx.now,
                lastAt: fx.now,
              }),
            },
          },
        },
      ], 'test:plant-stale');

      await fx.service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID });

      let card = fx.service.getCard('stale-card');
      assert.equal(card.columnId, 'quality-audit');
      assert.equal(card.metadata.escalation, undefined);
      assert.equal(card.metadata.staleAuditRestarts, 1);
      assert.notEqual(
        fx.sg.get('workflowChecks/stale-card').checks.audit.status,
        'passed',
        'the passed audit is invalidated',
      );
      let runs = Object.values(fx.sg.get('workflowRuns') ?? {})
        .filter(run => run.cardId === 'stale-card' && run.id !== 'run-stale-card');
      assert.equal(runs.filter(run => run.roleRouting?.stage === 'audit').length, 1, 'a new audit run was requested');
      assert.equal(runs.filter(run => run.roleRouting?.stage === 'execute').length, 0, 'no execute run was dispatched');
    });

    it('stops restarting the audit after its restart limit and leaves the escalation to the orchestrator', async () => {
      let wtPath = path.join(fx.tmpDir, 'worktrees', 'capped-card');
      fx.plantAuditedCard('capped-card', wtPath);
      await fx.drive();
      fx.sg.commit([
        {
          op: 'set',
          path: 'workflowCards/capped-card',
          value: {
            ...fx.service.getCard('capped-card'),
            columnId: 'in-progress',
            metadata: {
              ...fx.service.getCard('capped-card').metadata,
              staleAuditRestarts: 3,
              escalation: normalizeWorkflowEscalationState({
                kind: 'insufficient_permission',
                attemptCount: 0,
                lastEscalation: {
                  kind: 'insufficient_permission',
                  detail: STALE_DETAIL,
                  at: fx.now,
                },
                firstAt: fx.now,
                lastAt: fx.now,
              }),
            },
          },
        },
      ], 'test:plant-capped');

      await fx.service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID });

      let card = fx.service.getCard('capped-card');
      assert.equal(card.metadata.staleAuditRestarts, 3);
      assert.equal(card.metadata.escalation.attemptCount, 1, 'the escalation is re-engaged, not restarted');
    });

    it('keeps the kind of a stale-audit refusal reported by a blocked run on a held card', async () => {
      let wtPath = path.join(fx.tmpDir, 'worktrees', 'blocked-card');
      fx.plantAuditedCard('blocked-card', wtPath);
      await fx.drive();
      let chat = fx.sg.createChat({
        name: 'blocked orchestrator',
      });
      fx.sg.appendChatMessage(chat.id, {
        role: 'agent',
        taskId: 'task-blocked',
        text: `WORKFLOW_RESULT: blocked\nESCALATION_KIND: insufficient_permission\nESCALATION_DETAIL: ${STALE_DETAIL}`,
      });
      fx.plantRun('blocked-card', 'run-blocked', {
        taskIds: ['task-blocked'],
        startedAt: fx.now,
        updatedAt: fx.now,
      });
      fx.sg.commit([
        {
          op: 'set',
          path: 'workflowRuns/run-blocked',
          value: {
            ...fx.sg.get('workflowRuns/run-blocked'),
            chatId: chat.id,
          },
        },
      ], 'test:plant-blocked-run');

      await fx.reconcile(fx.runtimeTasks([{
        id: 'task-blocked',
        status: 'error',
        chatId: chat.id,
        startedAt: fx.now,
        lastEventAt: fx.now,
      }]));

      let escalation = fx.service.getCard('blocked-card').metadata.escalation;
      assert.equal(escalation?.kind, 'insufficient_permission');
      await fx.service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID });
      assert.equal(fx.service.getCard('blocked-card').columnId, 'quality-audit');
      assert.equal(fx.service.getCard('blocked-card').metadata.escalation, undefined);
      let runs = Object.values(fx.sg.get('workflowRuns') ?? {}).filter(run => run.cardId === 'blocked-card');
      assert.equal(runs.filter(run => run.roleRouting?.stage === 'audit').length, 1, 'the audit was requested');
    });
  });

  describe('completed run on a waiting card', () => {
    it('wakes the orchestrator with a return keyed by a completed execute or audit run', async () => {
      let wtPath = path.join(fx.tmpDir, 'worktrees', 'done-run');
      fx.plantAuditedCard('done-run', wtPath);
      await fx.drive();
      fx.plantRun('done-run', 'run-extra', {
        taskIds: ['task-extra'],
        startedAt: fx.now,
        updatedAt: fx.now,
        stage: 'execute',
      });

      await fx.reconcile(fx.runtimeTasks([{
        id: 'task-extra',
        status: 'completed',
        startedAt: fx.now,
        lastEventAt: fx.now,
      }]));

      let returns = fx.service.getCard('done-run').metadata.returns;
      assert.equal(returns.filter(event => event.eventId === 'commit-wait-run-extra').length, 1);
    });

    it('does not wake the orchestrator for its own completed commit-decision turn', async () => {
      let wtPath = path.join(fx.tmpDir, 'worktrees', 'own-turn');
      fx.plantAuditedCard('own-turn', wtPath);
      await fx.drive();
      fx.plantRun('own-turn', 'run-orchestrator', {
        taskIds: ['task-orchestrator'],
        startedAt: fx.now,
        updatedAt: fx.now,
        stage: 'orchestrate',
      });

      await fx.reconcile(fx.runtimeTasks([{
        id: 'task-orchestrator',
        status: 'completed',
        startedAt: fx.now,
        lastEventAt: fx.now,
      }]));

      let returns = fx.service.getCard('own-turn').metadata.returns ?? [];
      assert.equal(returns.filter(event => event.eventId === 'commit-wait-run-orchestrator').length, 0);
    });
  });

  describe('commit decision wake', () => {
    it('wakes the orchestrator for a return that arrives while the card waits, even with an escalation episode', async () => {
      let tmpWorktree = path.join(fx.tmpDir, 'worktrees', 'parked');
      fx.plantAuditedCard('parked', tmpWorktree);
      await fx.drive();
      assert.equal(fx.service.getCard('parked').metadata.commitDecisionPending.runId, 'run-parked');

      fx.sg.commit([
        {
          op: 'set',
          path: 'workflowCards/parked',
          value: {
            ...fx.service.getCard('parked'),
            metadata: {
              ...fx.service.getCard('parked').metadata,
              escalation: normalizeWorkflowEscalationState({
                kind: 'needs_decision',
                attemptCount: 0,
                lastEscalation: {
                  kind: 'needs_decision',
                  detail: 'blocked',
                  at: fx.now,
                },
                firstAt: fx.now,
                lastAt: fx.now,
              }),
            },
          },
        },
      ], 'test:plant-escalation');

      await fx.service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID });

      let card = fx.service.getCard('parked');
      assert.equal(card.columnId, 'quality-audit', 'the wake moves no card');
      assert.ok(card.metadata.orchestratorTurn, 'the commit-decision return re-engaged the orchestrator');
      assert.equal(card.metadata.escalation.attemptCount, 1, 'the wake was accrued as one re-engagement');
    });
  });

  describe('finish decision retry', () => {
    it('asks for the decision on a retry of a recorded commit on a waiting card', async () => {
      let wtPath = path.join(fx.tmpDir, 'worktrees', 'retry');
      fx.plantAuditedCard('retry', wtPath);
      fx.plantBoardPass('retry', await workingContentRevision(wtPath, fx.headOf(wtPath)));
      let first = await fx.service.reviewCardCommitForCard({
        cardId: 'retry',
        commitReview: {
          paths: [],
          message: {
            subject: 'feat(backend): add the change',
          },
        },
      }, {});
      assert.equal(first.ok, true, first.reason);
      let committed = await fx.service.commitCardForCard({
        cardId: 'retry',
      }, {});
      assert.equal(committed.ok, true, committed.reason);
      await fx.drive();

      let retry = await fx.service.commitCardForCard({
        cardId: 'retry',
      }, {});
      assert.equal(retry.ok, false);
      assert.equal(retry.error, 'decision_required');
    });
  });
});
