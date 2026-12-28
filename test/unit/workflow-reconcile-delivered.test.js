import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_WORKFLOW_BOARD_ID, normalizeWorkflowRunInput, normalizeWorkflowTransitionEvent,
} from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { derivePrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { registerRedelivery, unregisterRedelivery } from '../../src/node/tracker-queue/redeliveries.js';

// reconcile_delivered closes already-delivered work without re-running, re-dispatching or committing anything.
const TRACKER_SOURCE = 'test:tracker';

describe('reconcile_delivered closes delivered work idempotently', () => {
  let tmpDir;
  let repo;
  let sg;
  let now;
  let idSeq;
  let gitCalls;
  let slotReleases;
  let service;
  let shas;

  function git(args, cwd = repo) {
    return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], {
      cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  function makeRepo() {
    repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(repo);
    git(['init', '-q', '-b', 'main']);
    git(['commit', '-q', '--allow-empty', '-m', 'base']);
    let delivered = git(['rev-parse', 'HEAD']);
    git(['commit', '-q', '--allow-empty', '-m', 'work']);
    let onBranch = git(['rev-parse', 'HEAD']);
    git(['reset', '-q', '--hard', delivered]);
    let orphan = git(['commit-tree', `${delivered}^{tree}`, '-p', delivered, '-m', 'off target']);
    return { delivered, orphan, onBranch };
  }

  function createService(releaseResult = () => ({ content: [{ type: 'text', text: 'ok' }] })) {
    gitCalls = [];
    slotReleases = [];
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async (_server, _method, payload) => {
          if (payload?.name === 'release_slot') {
            slotReleases.push(payload.arguments.admission_id);
            return releaseResult(payload.arguments.admission_id);
          }
          return { content: [{ type: 'text', text: 'ok' }] };
        },
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      worktreeOps: {
        isGitRepo: async () => true,
        commitWorktree: async () => {
          gitCalls.push('commit');
          return { ok: true, committed: true };
        },
        mergeWorktree: async () => {
          gitCalls.push('merge');
          return { ok: true, merged: true };
        },
        removeWorktree: async () => {
          gitCalls.push('remove');
          return { ok: true };
        },
        verifyStoredCommitApproval: async () => null,
        preserveCardEvidence: async () => ({ ok: true, dir: null, paths: [] }),
        reapOrphanWorktrees: async () => [],
        branchAheadOfBase: async () => ({ ok: true, count: 0 }),
      },
    });
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
  }

  function columnId(action) {
    return service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID).columns.find(column => column.automation?.action === action
      && (action !== 'close' || column.automation?.closeKind !== 'rejected'))?.id;
  }

  function rejectColumnId() {
    return service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID).columns.find(column => column.automation?.closeKind === 'rejected')?.id;
  }

  function plantCard(id, { column = 'commit-publish', audit = true } = {}) {
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Delivered work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    });
    if (audit) {
      service.createOrUpdateCard({ cardId: id, checks: { audit: 'passed' } }, humanPrincipal({ id: 'code-reviewer', label: 'code-reviewer' }));
    }
    let card = service.getCard(id);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${id}`,
      value: {
        ...card,
        columnId: column,
        lifecycle: 'idle',
        cwd: repo,
        metadata: { ...card.metadata, publication: { baseRef: 'main', branch: `agent-portal/${id}` } },
      },
    }], 'test:plant-delivered');
    return id;
  }

  function plantBackstopRetired(id) {
    let reason = 'Automatic re-engagement exhausted after 6 attempts without an orchestrator terminal decision; retiring the card to the reject terminal.';
    plantCard(id, { column: rejectColumnId() });
    let card = service.getCard(id);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          metadata: { ...card.metadata, resolution: { status: 'rejected', reason, at: 1200, by: 'daemon' } },
        },
      },
      {
        op: 'set',
        path: `workflowTransitions/evt-${id}`,
        value: normalizeWorkflowTransitionEvent({
          id: `evt-${id}`, eventType: 'transition', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
          fromColumnId: 'commit-publish', toColumnId: rejectColumnId(), actor: 'daemon', mode: 'auto', reason,
          status: 'accepted',
          sideEffects: [{ type: 'decision', resolution: 'rejected', detail: reason, attempts: 6 }],
        }, { id: `evt-${id}`, now: 1200 }),
      },
    ], 'test:plant-backstop');
    return id;
  }

  function transitionsFor(id) {
    return service.listWorkflowEvents({ cardId: id }).events.filter(event => event.eventType === 'transition');
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-delivered-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    shas = makeRepo();
    createService();
  });

  afterEach(async () => {
    unregisterRedelivery(TRACKER_SOURCE);
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('closes a card held in commit-publish and attaches verified commit SHAs as the release record', async () => {
    let id = plantCard('held-ok');

    let result = await service.reconcileDeliveredCard({ cardId: id, commitShas: [shas.delivered], reason: 'delivered by hand' });

    assert.equal(result.ok, true);
    assert.equal(result.idempotent, false);
    let card = service.getCard(id);
    assert.equal(card.columnId, columnId('close'));
    assert.deepEqual(card.metadata.releaseRecord.commits, [shas.delivered]);
    assert.equal(card.metadata.releaseRecord.targetBranch, 'main');
    assert.equal(transitionsFor(id).at(-1).toColumnId, columnId('close'));
    assert.deepEqual(gitCalls, [], 'reconcile never commits, merges or removes a worktree');
  });

  it('closes a delivered card without Git when no SHAs are given', async () => {
    let id = plantCard('no-git');

    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'delivered' });

    assert.equal(result.ok, true);
    assert.equal(service.getCard(id).columnId, columnId('close'));
    assert.deepEqual(service.getCard(id).metadata.releaseRecord.commits, [], 'no SHA is attached without being given');
  });

  it('preserves a queued admission during human delivery until its owner resolves it', async () => {
    let id = plantCard('queued-delivery');
    let card = service.getCard(id);
    let admission = { cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID, admissionId: 'queued-slot' };
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: { ...card, lifecycle: 'queued' } },
      { op: 'set', path: 'workflowAdmissions/queued-slot', value: admission },
      { op: 'set', path: 'workflowQueueEntries/queued-slot', value: admission },
      { op: 'set', path: `workflowAdmissionResolution/${id}`, value: {
        cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID, admissionId: 'queued-slot', phase: 'rolled_back',
      } },
    ], 'test:queued-admission');
    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'Verified delivery' });
    assert.equal(result.ok, true);
    assert.equal(service.getCard(id).columnId, columnId('close'));
    assert.equal(service.getCard(id).lifecycle, 'queued');
    assert.deepEqual(sg.get('workflowAdmissions/queued-slot'), admission);
    assert.deepEqual(sg.get('workflowQueueEntries/queued-slot'), admission);
    assert.deepEqual(slotReleases, []);
    assert.equal((await service.reconcileDeliveredCard({ cardId: id })).idempotent, true);
    assert.deepEqual(sg.get('workflowQueueEntries/queued-slot'), admission);
  });

  it('closes a backstop-retired card whose audit PASSED, and clears the stale rejection', async () => {
    let id = plantBackstopRetired('retired-ok');

    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'audit passed before the backstop' });

    assert.equal(result.ok, true);
    let card = service.getCard(id);
    assert.equal(card.columnId, columnId('close'));
    assert.equal(card.metadata.resolution.status, 'delivered');
    assert.equal(card.metadata.escalation, undefined);
  });

  it('closes a delivered card that waits for the owner in the decision column', async () => {
    let id = plantCard('held-elsewhere', { column: 'needs-decision' });
    let card = service.getCard(id);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${id}`,
      value: {
        ...card,
        metadata: { ...card.metadata, awaitingHuman: { stage: 'needs-decision', at: 900 } },
      },
    }], 'test:delivered-hold-elsewhere');

    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'held after audit PASS' });

    assert.equal(result.ok, true);
    assert.equal(service.getCard(id).columnId, columnId('close'));
    assert.equal(service.getCard(id).metadata.awaitingHuman, undefined, 'the hold marker is cleared');
  });

  it('refuses an unknown commit SHA and leaves the card untouched', async () => {
    let id = plantCard('unknown-sha');
    let before = service.getCard(id);

    let result = await service.reconcileDeliveredCard({
      cardId: id, commitShas: ['1234567890abcdef1234567890abcdef12345678'], reason: 'typo',
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, 'unknown_commit');
    assert.equal(service.getCard(id).version, before.version);
    assert.equal(service.getCard(id).columnId, 'commit-publish');
  });

  it('refuses a commit that is not reachable from the target branch', async () => {
    let id = plantCard('off-branch');

    let result = await service.reconcileDeliveredCard({ cardId: id, commitShas: [shas.orphan], reason: 'off target' });

    assert.equal(result.ok, false);
    assert.equal(result.error, 'commit_not_on_target_branch');
    assert.equal(service.getCard(id).columnId, 'commit-publish');
  });

  it('refuses a card without an audit PASS', async () => {
    let id = plantCard('no-audit', { audit: false });

    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'not audited' });

    assert.equal(result.ok, false);
    assert.equal(result.error, 'audit_not_passed');
    assert.equal(service.getCard(id).columnId, 'commit-publish');
  });

  it('refuses a genuinely rejected card that was not retired by the escalation backstop', async () => {
    let id = plantCard('really-rejected', { column: rejectColumnId() });

    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'reopen' });

    assert.equal(result.ok, false);
    assert.equal(result.error, 'not_reconcilable');
    assert.equal(service.getCard(id).columnId, rejectColumnId());
  });

  it('a second call is a no-op that returns the existing record, with no duplicate events', async () => {
    let id = plantCard('twice');
    let first = await service.reconcileDeliveredCard({ cardId: id, commitShas: [shas.delivered], reason: 'delivered' });
    let eventsAfterFirst = transitionsFor(id).length;
    let versionAfterFirst = service.getCard(id).version;

    let second = await service.reconcileDeliveredCard({ cardId: id, commitShas: [shas.delivered], reason: 'delivered' });

    assert.equal(second.ok, true);
    assert.equal(second.idempotent, true);
    assert.deepEqual(second.releaseRecord, first.releaseRecord);
    assert.equal(transitionsFor(id).length, eventsAfterFirst, 'no duplicate transition event');
    assert.equal(service.getCard(id).version, versionAfterFirst, 'the card is not rewritten');
    assert.deepEqual(gitCalls, []);
  });

  it('consumes pending decisions on delivery and ignores a late failure after restart', async () => {
    let id = plantCard('late-failure');
    let card = service.getCard(id);
    sg.merge(`workflowCards/${id}`, {
      metadata: {
        ...card.metadata,
        escalation: { active: true, kind: 'needs_decision', detail: 'CLI error' },
        commitDecisionPending: { runId: 'late-run', at: 1000 },
        reworkCycles: 2,
        orchestratorBlock: { cause: 'undecided' },
        returns: [{ eventId: 'pending', actionable: true, kind: 'needs_decision' }],
      },
    });
    let run = normalizeWorkflowRunInput({
      id: 'late-run', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
      status: 'running', taskIds: ['late-task'], roleRouting: { stage: 'execute' },
    }, { id: 'late-run', now: 1000 });
    sg.commit([{ op: 'set', path: 'workflowRuns/late-run', value: run }], 'test:late-run');
    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'Verified delivery' });
    assert.equal(result.ok, true);
    let delivered = service.getCard(id);
    sg.merge(`workflowCards/${id}`, {
      metadata: { ...delivered.metadata, escalation: { active: true, kind: 'needs_decision' } },
    });
    assert.equal((await service.reconcileDeliveredCard({ cardId: id, reason: 'Replay' })).idempotent, true);
    assert.equal(service.getCard(id).metadata.escalation, undefined);
    sg.merge(`workflowCards/${id}`, {
      metadata: { ...service.getCard(id).metadata, awaitingHuman: { stage: 'needs-decision' } },
    });
    createService();
    let tasks = new Map([['late-task', { id: 'late-task', status: 'error', error: 'CLI error' }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    let closed = service.getCard(id);
    assert.equal(closed.columnId, columnId('close'));
    for (let key of ['escalation', 'commitDecisionPending', 'reworkCycles', 'orchestratorBlock']) {
      assert.equal(closed.metadata[key], undefined);
    }
    assert.ok(closed.metadata.returns[0].consumedAt);
    assert.equal(closed.metadata.awaitingHuman, undefined);
    assert.notEqual(sg.get('workflowRuns/late-run').status, 'completed');
    assert.equal(service.enqueueWorkflowCard({ cardId: id }).ok, false);
    assert.equal((await service.reconcileDeliveredCard({ cardId: id, reason: 'Replay' })).idempotent, true);
  });

  it('keeps an unfinished failure actionable and refuses unaudited delivery', async () => {
    let id = plantCard('unfinished', { audit: false });
    let run = normalizeWorkflowRunInput({
      id: 'failed-run', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
      status: 'running', taskIds: ['failed-task'], roleRouting: { stage: 'execute' },
    }, { id: 'failed-run', now: 1000 });
    sg.commit([{ op: 'set', path: 'workflowRuns/failed-run', value: run }], 'test:failed-run');
    let tasks = new Map([['failed-task', { id: 'failed-task', status: 'error', error: 'CLI error' }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    assert.equal(service.getCard(id).metadata.runRecovery?.owner, 'project');
    assert.match(service.getCard(id).metadata.orchestratorTurn.outcome, /CLI error/);
    let refused = await service.reconcileDeliveredCard({ cardId: id, reason: 'Unverified' });
    assert.equal(refused.error, 'audit_not_passed');
    assert.notEqual(service.getCard(id).columnId, columnId('close'));
  });

  it('releases only the ended run ownership on a late completion, retaining history', async () => {
    let id = plantCard('late-completion');
    let run = normalizeWorkflowRunInput({
      id: 'completed-late', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id, admissionId: 'late-admission',
      status: 'running', taskIds: ['completed-task'], roleRouting: { stage: 'execute' },
    }, { id: 'completed-late', now: 1000 });
    sg.commit([{ op: 'set', path: 'workflowRuns/completed-late', value: run }], 'test:run');
    assert.equal((await service.reconcileDeliveredCard({ cardId: id, reason: 'Verified' })).ok, true);
    let card = service.getCard(id);
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: {
        ...card, lifecycle: 'running',
        metadata: { ...card.metadata, returns: [{ eventId: 'history', consumedAt: 900, actionable: true }] },
      } },
      { op: 'set', path: `workflowLeases/${id}`, value: { cardId: id, runId: run.id } },
      { op: 'set', path: 'workflowAdmissions/late-admission', value: {
        admissionId: 'late-admission', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
      { op: 'set', path: 'workflowQueueEntries/late-admission', value: {
        admissionId: 'late-admission', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
    ], 'test:ownership');
    let tasks = new Map([['completed-task', { id: 'completed-task', status: 'completed' }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    let settled = service.getCard(id);
    assert.equal(sg.get('workflowRuns/completed-late').status, 'completed');
    assert.equal(sg.get(`workflowLeases/${id}`), undefined);
    assert.equal(sg.get('workflowAdmissions/late-admission'), undefined);
    assert.equal(sg.get('workflowQueueEntries/late-admission'), undefined);
    assert.deepEqual(settled.metadata.returns, [{ eventId: 'history', consumedAt: 900, actionable: true }]);
    assert.deepEqual(slotReleases, ['late-admission']);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    assert.equal(service.getCard(id).version, settled.version);
    assert.equal(service.getCard(id).updatedAt, settled.updatedAt);
    assert.deepEqual(slotReleases, ['late-admission']);
  });

  it('retains failed release ownership and retries only unacknowledged admissions', async () => {
    let fail = true;
    createService(id => id === 'retry' && fail ? { isError: true } : { content: [] });
    let id = plantCard('release-retry');
    assert.equal((await service.reconcileDeliveredCard({ cardId: id, reason: 'Verified' })).ok, true);
    let card = service.getCard(id);
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: { ...card, lifecycle: 'running' } },
      { op: 'set', path: `workflowLeases/${id}`, value: { cardId: id, runId: 'ended' } },
      { op: 'set', path: 'workflowRuns/ended', value: normalizeWorkflowRunInput({
        id: 'ended', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: 'completed', taskIds: ['ended-task'], admissionId: 'retry',
      }, { id: 'ended', now: 1000 }) },
      { op: 'set', path: 'workflowRuns/ack-run', value: normalizeWorkflowRunInput({
        id: 'ack-run', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: 'completed', admissionId: 'ack',
      }, { id: 'ack-run', now: 1000 }) },
      ...['ack', 'retry'].flatMap(admissionId => [
        { op: 'set', path: `workflowAdmissions/${admissionId}`, value: {
          admissionId, cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
        } },
        { op: 'set', path: `workflowQueueEntries/${admissionId}`, value: {
          admissionId, cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
        } },
      ]),
    ], 'test:release-retry');
    let reconcile = () => service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(),
    );
    await reconcile();
    assert.ok(sg.get(`workflowLeases/${id}`));
    assert.ok(sg.get('workflowAdmissions/retry'));
    assert.ok(sg.get('workflowQueueEntries/retry'));
    assert.equal(sg.get('workflowAdmissions/ack'), undefined);
    fail = false;
    await reconcile();
    let settled = service.getCard(id);
    assert.equal(settled.lifecycle, 'idle');
    await reconcile();
    assert.equal(sg.get(`workflowLeases/${id}`), undefined);
    assert.equal(sg.get('workflowAdmissions/retry'), undefined);
    assert.equal(sg.get('workflowQueueEntries/retry'), undefined);
    assert.deepEqual(slotReleases, ['ack', 'retry', 'retry']);
    assert.equal(service.getCard(id).version, settled.version);
    assert.equal(service.getCard(id).updatedAt, settled.updatedAt);
  });

  for (let withLease of [false, true]) it(`retries concurrent completions: lease ${withLease}`, async () => {
    let fail = true;
    createService(() => fail ? { isError: true } : { content: [] });
    let id = plantCard('late-release');
    assert.equal((await service.reconcileDeliveredCard({ cardId: id, reason: 'Verified' })).ok, true);
    let card = service.getCard(id);
    let run = normalizeWorkflowRunInput({
      id: 'late-run', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
      status: 'running', taskIds: ['late-task'], admissionId: 'retry',
    }, { id: 'late-run', now: 1000 });
    let second = normalizeWorkflowRunInput({
      id: 'second-run', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
      status: 'running', taskIds: ['second-task'],
    }, { id: 'second-run', now: 1000 });
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: { ...card, lifecycle: 'running' } },
      { op: 'set', path: 'workflowRuns/late-run', value: run },
      { op: 'set', path: 'workflowRuns/second-run', value: second },
      ...(withLease ? [{
        op: 'set', path: `workflowLeases/${id}`, value: { cardId: id, runId: run.id },
      }] : []),
      { op: 'set', path: 'workflowAdmissions/retry', value: {
        admissionId: 'retry', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
      { op: 'set', path: 'workflowQueueEntries/retry', value: {
        admissionId: 'retry', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
      { op: 'set', path: 'workflowAdmissions/foreign', value: {
        admissionId: 'foreign', cardId: 'foreign-card', boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
      { op: 'set', path: 'workflowQueueEntries/foreign', value: {
        admissionId: 'foreign', cardId: 'foreign-card',
      } },
      { op: 'set', path: 'workflowAdmissions/other-board', value: {
        admissionId: 'other-board', cardId: id, boardId: 'other-board',
      } },
      { op: 'set', path: 'workflowQueueEntries/other-board', value: {
        admissionId: 'other-board', cardId: id, boardId: 'other-board',
      } },
      { op: 'set', path: 'workflowAdmissions/unknown', value: {
        admissionId: 'unknown', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
      { op: 'set', path: 'workflowQueueEntries/unknown', value: { admissionId: 'unknown', cardId: id } },
    ], 'test:late-release');
    let tasks = new Map(['late-task', 'second-task'].map(taskId => [
      taskId, { id: taskId, status: 'completed' },
    ]));
    let reconcile = () => service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks,
    );
    await reconcile();
    assert.equal(sg.get('workflowRuns/late-run').status, 'completed');
    assert.equal(sg.get('workflowRuns/second-run').status, 'completed');
    assert.deepEqual(slotReleases, ['retry']);
    assert.equal(sg.get(`workflowAdmissionResolution/${id}`).admissionId, 'retry');
    assert.equal(Boolean(sg.get(`workflowLeases/${id}`)), withLease);
    assert.equal(service.getCard(id).lifecycle, 'running');
    fail = false;
    await reconcile();
    let settled = service.getCard(id);
    assert.equal(settled.lifecycle, 'idle');
    assert.equal(sg.get(`workflowLeases/${id}`), undefined);
    assert.equal(sg.get(`workflowAdmissionResolution/${id}`), undefined);
    assert.equal(sg.get('workflowAdmissions/retry'), undefined);
    assert.equal(sg.get('workflowQueueEntries/retry'), undefined);
    assert.ok(sg.get('workflowAdmissions/foreign'));
    assert.ok(sg.get('workflowQueueEntries/foreign'));
    assert.ok(sg.get('workflowAdmissions/other-board'));
    assert.ok(sg.get('workflowQueueEntries/other-board'));
    assert.ok(sg.get('workflowAdmissions/unknown'));
    assert.ok(sg.get('workflowQueueEntries/unknown'));
    await reconcile();
    assert.deepEqual(slotReleases, ['retry', 'retry']);
    assert.equal(service.getCard(id).version, settled.version);
    assert.equal(service.getCard(id).updatedAt, settled.updatedAt);
  });

  for (let resolve of [false, true]) it(`preserves replacements during release, resolution ${resolve}`,
    async () => {
      let id = plantCard('replacement');
      assert.equal((await service.reconcileDeliveredCard({ cardId: id, reason: 'Verified' })).ok, true);
      let card = service.getCard(id);
      let run = normalizeWorkflowRunInput({
        id: 'ended', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: 'completed', admissionId: 'old',
      }, { id: 'ended', now: 1000 });
      sg.commit([
        { op: 'set', path: 'workflowRuns/ended', value: run },
        { op: 'set', path: `workflowLeases/${id}`, value: { cardId: id, runId: 'ended' } },
        ...(resolve ? [{ op: 'set', path: `workflowAdmissionResolution/${id}`, value: {
          cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID, admissionId: 'old', phase: 'rolled_back',
        } }] : []),
        { op: 'set', path: 'workflowAdmissions/old', value: {
          admissionId: 'old', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
        } },
        { op: 'set', path: 'workflowQueueEntries/old', value: {
          admissionId: 'old', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
        } },
      ], 'test:old');
      createService(() => {
        sg.commit([
          { op: 'set', path: `workflowCards/${id}`, value: { ...card, lifecycle: 'running' } },
          { op: 'set', path: `workflowLeases/${id}`, value: { cardId: id, runId: 'replacement' } },
          ...(resolve ? [{ op: 'set', path: `workflowAdmissionResolution/${id}`, value: {
            cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID, admissionId: 'new', phase: 'admitting',
          } }] : []),
          { op: 'set', path: 'workflowRuns/replacement', value: normalizeWorkflowRunInput({
            id: 'replacement', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
            status: 'running', admissionId: 'new', taskIds: ['replacement-task'],
          }, { id: 'replacement', now: 1000 }) },
          { op: 'delete', path: 'workflowAdmissions/old' },
          { op: 'delete', path: 'workflowQueueEntries/old' },
          { op: 'set', path: 'workflowAdmissions/new', value: {
            admissionId: 'new', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
          } },
          { op: 'set', path: 'workflowQueueEntries/new', value: {
            admissionId: 'new', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
          } },
        ], 'test:replacement');
        return { content: [] };
      });
      if (resolve) {
        await service.reconcileWorkflowAdmissions({ boardId: DEFAULT_WORKFLOW_BOARD_ID });
      } else {
        await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map());
      }
      let replacement = service.getCard(id);
      assert.equal(replacement.lifecycle, 'running');
      assert.equal(sg.get(`workflowLeases/${id}`).runId, 'replacement');
      assert.ok(sg.get('workflowAdmissions/new'));
      assert.ok(sg.get('workflowQueueEntries/new'));
      if (resolve) assert.equal(sg.get(`workflowAdmissionResolution/${id}`).admissionId, 'new');
      await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map());
      assert.equal(service.getCard(id).version, replacement.version);
      assert.deepEqual(slotReleases, ['old']);
    });

  for (let leaseOwner of ['late', 'live']) it(`settles both runs with a ${leaseOwner} lease`, async () => {
    let id = plantCard('live-owner');
    assert.equal((await service.reconcileDeliveredCard({ cardId: id, reason: 'Verified' })).ok, true);
    sg.merge(`workflowCards/${id}`, { lifecycle: 'running' });
    let runs = ['late', 'live'].map(runId => normalizeWorkflowRunInput({
      id: runId, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
      status: 'running', taskIds: [`${runId}-task`], admissionId: 'live-admission',
    }, { id: runId, now: 1000 }));
    sg.commit([
      ...runs.map(run => ({ op: 'set', path: `workflowRuns/${run.id}`, value: run })),
      { op: 'set', path: `workflowLeases/${id}`, value: { cardId: id, runId: leaseOwner } },
      { op: 'set', path: 'workflowQueueEntries/live-admission', value: {
        admissionId: 'live-admission', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
      { op: 'set', path: 'workflowAdmissions/live-admission', value: {
        admissionId: 'live-admission', cardId: id, boardId: DEFAULT_WORKFLOW_BOARD_ID,
      } },
    ], 'test:live-owner');
    let tasks = new Map([['late-task', { id: 'late-task', status: 'completed' }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    assert.equal(service.getCard(id).lifecycle, 'running');
    assert.equal(sg.get(`workflowLeases/${id}`).runId, leaseOwner);
    assert.ok(sg.get('workflowQueueEntries/live-admission'));
    assert.ok(sg.get('workflowAdmissions/live-admission'));
    assert.deepEqual(slotReleases, []);
    tasks.set('live-task', { id: 'live-task', status: 'completed' });
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    assert.equal(sg.get(`workflowLeases/${id}`), undefined);
    assert.equal(sg.get('workflowQueueEntries/live-admission'), undefined);
    assert.equal(sg.get('workflowAdmissions/live-admission'), undefined);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    assert.deepEqual(slotReleases, ['live-admission']);
  });

  it('refuses an agent principal, even one holding card.control, and leaves the card untouched', async () => {
    let id = plantCard('agent-refused');
    let before = service.getCard(id);
    let agent = derivePrincipal({ channel: 'mcp', verifiedSlug: 'orchestrator' });

    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'self-approval' }, { principal: agent });

    assert.equal(result.ok, false);
    assert.equal(result.error, 'human_required');
    assert.equal(service.getCard(id).version, before.version);
    assert.equal(service.getCard(id).columnId, 'commit-publish');
  });

  it('corrects the tracker source row once: a second reconcile does not call the redelivery again', async () => {
    let calls = [];
    registerRedelivery(TRACKER_SOURCE, async args => {
      calls.push(args);
      return { ok: true, idempotent: false };
    });
    let id = plantCard('tracked');
    let card = service.getCard(id);
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: { ...card, metadata: { ...card.metadata, tracker: { sourceId: TRACKER_SOURCE, taskId: 'T-9', revision: 1 } } } }], 'test:tracked');

    let first = await service.reconcileDeliveredCard({ cardId: id, commitShas: [shas.delivered], reason: 'delivered' });
    let second = await service.reconcileDeliveredCard({ cardId: id, commitShas: [shas.delivered], reason: 'delivered' });

    assert.equal(first.trackerDelivery.state, 'delivered');
    assert.equal(second.idempotent, true);
    assert.equal(second.trackerDelivery.state, 'delivered');
    assert.equal(calls.length, 1, 'the row is corrected once');
    assert.equal(calls[0].taskId, 'T-9');
    assert.equal(calls[0].sessionId, id);
    assert.match(calls[0].output, /commits [0-9a-f]{12} on main/);
    assert.equal(service.getCard(id).metadata.releaseRecord.trackerDelivered, true);
  });

  it('leaves the row correction pending while the tracker source is not running, then delivers on the next call', async () => {
    let id = plantCard('pending-tracker');
    let card = service.getCard(id);
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: { ...card, metadata: { ...card.metadata, tracker: { sourceId: TRACKER_SOURCE, taskId: 'T-10', revision: 1 } } } }], 'test:pending');

    let closed = await service.reconcileDeliveredCard({ cardId: id, reason: 'delivered' });
    assert.equal(closed.columnId, columnId('close'));
    assert.equal(closed.trackerDelivery.state, 'pending');

    let delivered = [];
    registerRedelivery(TRACKER_SOURCE, async args => {
      delivered.push(args);
      return { ok: true };
    });
    let retried = await service.reconcileDeliveredCard({ cardId: id, reason: 'delivered' });
    assert.equal(retried.trackerDelivery.state, 'delivered');
    assert.equal(delivered.length, 1);
  });
});
