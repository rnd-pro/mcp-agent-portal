import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID, normalizeWorkflowTransitionEvent } from '../../src/iso/workflow-board.js';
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

  function createService() {
    gitCalls = [];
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
      probeReleaseTests: async () => ({ available: false }),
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

  it('closes a backstop-retired card whose audit PASSED, and clears the stale rejection', async () => {
    let id = plantBackstopRetired('retired-ok');

    let result = await service.reconcileDeliveredCard({ cardId: id, reason: 'audit passed before the backstop' });

    assert.equal(result.ok, true);
    let card = service.getCard(id);
    assert.equal(card.columnId, columnId('close'));
    assert.equal(card.metadata.resolution.status, 'delivered');
    assert.equal(card.metadata.escalation, undefined);
  });

  it('closes a delivered card the backstop held in a column other than publish', async () => {
    let id = plantCard('held-elsewhere', { column: 'in-progress' });
    let card = service.getCard(id);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${id}`,
      value: {
        ...card,
        metadata: { ...card.metadata, awaitingHuman: { stage: 'in-progress', action: 'delivered_hold', at: 900 } },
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
