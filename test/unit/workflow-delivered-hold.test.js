import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID, deriveWorkflowWaiting } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { workingRevision } from '../../src/node/project-graph/technical-context.js';
import { auditSnapshot, initAuditRepository } from './support/audit-repository.js';

const HOUR = 3600 * 1000;

// A card held after its audit PASSED is delivered work. It must never be escalated, re-engaged, rejected or
// reported as failed, however long it rests, and the release tail never runs a Git operation on its own.
describe('delivered work under a named hold', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let git;
  let service;

  function createService({ publishMode, probeGate = { available: true, hasDiff: true, hygiene: true } }) {
    git = { calls: [], removed: [], reaped: [] };
    let record = (op) => async () => {
      git.calls.push(op);
      return { ok: true, committed: true, merged: true, sha: 'abc1234' };
    };
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      worktreeOps: {
        isGitRepo: async () => true,
        provisionWorktree: async () => ({ ok: false }),
        runCommitReviewChecks: async () => ({}),
        reviewCardCommit: async () => ({ ok: false }),
        verifyStoredCommitApproval: async () => null,
        preserveCardEvidence: async () => ({ ok: true, dir: null, paths: [] }),
        commitWorktree: record('commit'),
        mergeWorktree: record('merge'),
        removeWorktree: async ({ worktreePath }) => {
          git.calls.push('remove');
          git.removed.push(worktreePath);
          return { ok: true };
        },
        reapOrphanWorktrees: async ({ isLive }) => {
          git.reaped.push(isLive);
          return [];
        },
        branchAheadOfBase: async () => ({ ok: true, count: 1 }),
      },
      probeReleaseGate: () => probeGate,
    });
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode } }, { gatedBy: 'board.control' });
  }

  function plantHeldCard(id, { column = 'commit-publish', awaitingHuman = null, escalation = null, audited = true } = {}) {
    let card = service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Delivered work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    }).card;
    if (audited) {
      let reviewer = humanPrincipal({ id: 'code-reviewer', label: 'code-reviewer' });
      service.createOrUpdateCard({ cardId: id, checks: { audit: 'passed' } }, reviewer);
    }
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...service.getCard(id),
          columnId: column,
          lifecycle: 'idle',
          metadata: {
            ...card.metadata,
            enteredColumnAt: 900,
            ...(awaitingHuman ? { awaitingHuman } : {}),
            ...(escalation ? { escalation } : {}),
          },
        },
      },
      {
        op: 'set',
        path: `workflowRuns/run-${id}`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${id}`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          status: 'completed',
          taskIds: [`task-${id}`],
          startedAt: 800,
          updatedAt: 950,
          completedAt: 950,
          leaseOwner: 'code-reviewer',
        },
      },
    ], 'test:plant-held');
    return id;
  }

  async function sweep(rounds) {
    for (let index = 0; index < rounds; index += 1) {
      now += 6 * HOUR;
      service.escalateStaleCards(DEFAULT_WORKFLOW_BOARD_ID);
      await service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, {});
    }
  }

  function holdReason(id) {
    let card = service.getCard(id);
    return deriveWorkflowWaiting(card, { now, inHoldColumn: card.columnId === 'commit-publish' })?.reason ?? null;
  }

  function drive(tasks = new Map()) {
    return service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks, { drive: true });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivered-hold-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (let publishMode of ['manual', 'after_audit']) {
    it(`a card held after audit PASS (publishMode ${publishMode}) is never escalated, re-engaged, rejected or failed`, async () => {
      createService({ publishMode });
      let stale = plantHeldCard(`held-${publishMode}`, {
        escalation: {
          kind: 'rework',
          detail: 'earlier re-route',
          attemptCount: 1,
          firstAt: 900,
          lastAt: 900,
          nextAttemptAt: 950,
          lastEscalation: { schema: 'workflow-escalation/v1', kind: 'rework', detail: 'earlier re-route', options: [], at: 900 },
        },
      });
      let marked = plantHeldCard(`marked-${publishMode}`, {
        awaitingHuman: { stage: 'commit-publish', action: 'publish', at: 900 },
      });
      let plain = plantHeldCard(`plain-${publishMode}`);
      await sweep(6);

      for (let id of [stale, marked, plain]) {
        let card = service.getCard(id);
        assert.equal(card.columnId, 'commit-publish', `${id} stays in its hold column`);
        assert.equal(card.metadata.resolution, undefined, `${id} is not retired`);
        assert.equal(card.metadata.escalation?.attemptCount ?? 0, id === stale ? 1 : 0, `${id} accrues no re-engagement attempts`);
        assert.equal(holdReason(id), 'hold', `${id} rests under a named hold wait`);
      }
    });
  }

  it('a stale awaitingHuman marker holds nothing, and a move out of its column clears it so the next stage starts', async () => {
    createService({ publishMode: 'manual' });
    let id = plantHeldCard('stale-marker', {
      column: 'in-progress',
      awaitingHuman: { stage: 'quality-audit', action: 'audit', at: 900 },
      audited: false,
    });
    assert.equal(holdReason(id), null, 'a marker of another column is not a hold');
    let runsBefore = new Set(service.getRunsForCard(id).map(run => run.id));

    let moved = await service.requestWorkflowTransition({
      cardId: id,
      fromColumnId: 'in-progress',
      toColumnId: 'quality-audit',
      expectedVersion: service.getCard(id).version,
      actor: 'human',
      reason: 'move for audit',
    });

    assert.equal(moved.status, 'accepted');
    assert.equal(service.getCard(id).columnId, 'quality-audit');
    assert.equal(service.getCard(id).metadata.awaitingHuman, undefined, 'the move clears the marker');
    assert.notEqual(holdReason(id), 'hold');
    assert.ok(service.getRunsForCard(id).some(run => !runsBefore.has(run.id)), 'the audit stage starts a new run on the moved card');
  });

  it('a card held by a publish-column stage is never raised as a stale needs_decision', async () => {
    createService({ publishMode: 'manual' });
    let id = plantHeldCard('stale-check');
    await sweep(3);
    assert.equal(service.getCard(id).metadata.escalation, undefined, 'the stale sweep skips a named hold');
  });

  it('the escalation backstop preserves a PASS card in its own stage', async () => {
    createService({ publishMode: 'manual' });
    let id = plantHeldCard('backstop-pass', {
      column: 'in-progress',
      escalation: {
        kind: 'rework',
        detail: 'loop',
        attemptCount: 99,
        firstAt: 900,
        lastAt: 900,
        nextAttemptAt: 950,
        lastEscalation: { schema: 'workflow-escalation/v1', kind: 'rework', detail: 'loop', options: [], at: 900 },
      },
    });
    await service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, {});
    let card = service.getCard(id);
    assert.equal(card.columnId, 'in-progress');
    assert.equal(card.metadata.resolution, undefined, 'a delivered card is not rejected');
    assert.equal(card.metadata.orchestratorBlock.cause, 'reengagement_cap');
  });

  it('a delivered card of an open task keeps its worktree: the orphan reaper counts it live, and a rejected card is not', async () => {
    createService({ publishMode: 'manual' });
    service.updateWorkflowBoard({ automation: { worktreeIsolation: true } });
    let rejectId = service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID).columns.find(column => column.automation?.closeKind === 'rejected').id;
    let plantWorktreeCard = (id, column, rootCardId = id) => {
      let card = service.createOrUpdateCard({
        id,
        title: `Card ${id}`,
        body: 'Work item.',
        columnId: 'in-progress',
        projectId: 'agent-portal',
        domain: 'backend',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
        actor: 'test',
      }).card;
      sg.commit([{
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          columnId: column,
          lifecycle: 'idle',
          metadata: { ...card.metadata, rootCardId, worktree: { path: `/wt/${id}`, branch: `agent-portal/${id}`, baseRef: 'main', repoRoot: tmpDir } },
        },
      }], 'test:worktree-card');
    };
    plantWorktreeCard('open-task', 'in-progress');
    plantWorktreeCard('kept-delivered', 'done', 'open-task');
    plantWorktreeCard('discarded', rejectId);

    await drive();

    let live = git.reaped.at(-1);
    assert.ok(live('kept-delivered'), 'the delivered card is live for the reaper');
    assert.equal(live('discarded'), false, 'a reject terminal is not live');
    assert.equal(git.removed.includes('/wt/kept-delivered'), false, 'the delivered worktree is never removed');
    assert.ok(service.getCard('kept-delivered').metadata.worktree, 'the delivered card keeps its worktree pointer');
    assert.ok(git.removed.includes('/wt/discarded'), 'the rejected card worktree is still reaped');
  });

  it('the release tail never runs a Git operation when audit PASSES, in either publish mode', async () => {
    let repo = initAuditRepository(path.join(tmpDir, 'audit-repo'));
    let baseSha = (await workingRevision(repo)).sha;
    for (let publishMode of ['manual', 'after_audit']) {
      createService({ publishMode });
      let id = `tail-${publishMode}`;
      service.createOrUpdateCard({
        id,
        title: `Card ${id}`,
        body: 'Work item.',
        columnId: 'in-progress',
        projectId: 'agent-portal',
        domain: 'backend',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
        actor: 'test',
      });
      let card = service.getCard(id);
      sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            columnId: 'quality-audit',
            lifecycle: 'idle',
            metadata: {
              ...card.metadata,
              worktree: {
                path: repo, branch: `agent-portal/${id}`, baseRef: 'main', baseSha, repoRoot: repo,
              },
            },
          },
        },
        {
          op: 'set',
          path: `workflowRuns/run-${id}`,
          value: {
            schema: 'workflow-run/v1', id: `run-${id}`, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
            status: 'completed', taskIds: [`task-${id}`], startedAt: 900, updatedAt: 950, completedAt: 950,
            auditRevision: await auditSnapshot({
              ...card, metadata: { ...card.metadata, worktree: { path: repo, baseSha } },
            }),
          },
        },
      ], 'test:plant-tail');
      let tasks = new Map([[`task-${id}`, { id: `task-${id}`, status: 'completed', completedAt: 1500, events: [{ text: 'Audit complete.\nCOMPLETION_PROOF: PASS' }] }]]);

      await drive(tasks);

      assert.equal(service.getCard(id).columnId, 'quality-audit', `${publishMode}: audit PASS waits for the commit decision`);
      assert.equal(service.getCard(id).metadata.commitDecisionPending.runId, `run-${id}`);
      assert.deepEqual(git.calls, [], `${publishMode}: the tail neither commits, merges nor removes the worktree`);
      assert.ok(service.getCard(id).metadata.worktree, `${publishMode}: uncommitted worktree is preserved`);
    }
  });
});
