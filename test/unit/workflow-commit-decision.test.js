import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID, deriveWorkflowWaiting } from '../../src/iso/workflow-board.js';
import { auditRefusal, commitAuditOf } from '../../src/node/workflow-commit-gate.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { resolveTaskScope } from '../../src/node/google-workspace/task-scope.js';

// The hand-off after an audit PASS: a card with changes waits for the project orchestrator's commit decision
// instead of closing, the /commit gate accepts the board's own independent PASS on the revision it passed, and
// an explicit COMPLETION_PROOF: FAIL is recorded as a failed audit.
describe('audit PASS hands a code card to the orchestrator commit decision', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;
  let reviewCalls;

  function initRepo(dir) {
    fs.mkdirSync(dir, { recursive: true });
    let git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git(['init', '-q', '-b', 'main']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-q', '--allow-empty', '-m', 'init']);
  }

  function gitIn(dir, args) {
    return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  }

  function headOf(dir) {
    return gitIn(dir, ['rev-parse', 'HEAD']);
  }

  function contentRevisionOf(id) {
    let wt = service.getCard(id).metadata.worktree;
    return workingContentRevision(wt.path, wt.baseSha);
  }

  function createService({ ahead = 1 } = {}) {
    reviewCalls = [];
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
        runCommitReviewChecks: async () => ({
          artifacts: { ok: true, detail: 'stub' },
        }),
        reviewCardCommit: async args => {
          reviewCalls.push(args);
          let refusal = auditRefusal(args.audit, args.revision);
          return refusal
            ? { ok: false, revalidate: true, reason: refusal }
            : { ok: true, committable: true, paths: [], leftOutside: [], approval: { targetBranch: args.targetBranch, paths: [], checks: args.reviewChecks } };
        },
        verifyStoredCommitApproval: async () => null,
        preserveCardEvidence: async () => ({ ok: true, dir: null, paths: [] }),
        commitWorktree: async () => ({ ok: true, committed: true, sha: 'abc1234', paths: [] }),
        mergeWorktree: async () => ({ ok: true, merged: true }),
        removeWorktree: async () => ({ ok: true }),
        reapOrphanWorktrees: async () => [],
        branchAheadOfBase: async () => ({ ok: true, count: ahead }),
      },
      probeReleaseGate: () => ({ available: true, hasDiff: false, hygiene: true }),
    });
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' });
  }

  // A card in quality-audit with an isolated git worktree (its changes are uncommitted) and a finished audit run.
  function plantAuditedCard(id, { worktree = true, runFinalText = null, signed = true, executedByAgents = ['backend-engineer'] } = {}) {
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
    let wtPath = path.join(tmpDir, 'worktrees', id);
    if (worktree) initRepo(wtPath);
    let baseSha = worktree ? headOf(wtPath) : null;
    let chatId = null;
    if (runFinalText !== null) {
      let chat = sg.createChat({ name: `audit ${id}` });
      sg.appendChatMessage(chat.id, { role: 'agent', taskId: `task-${id}`, text: runFinalText });
      chatId = chat.id;
    }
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
            executedByAgents,
            ...(worktree ? { worktree: { path: wtPath, branch: `agent-portal/${id}`, baseRef: 'main', baseSha, repoRoot: tmpDir } } : {}),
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
          startedAt: 900,
          updatedAt: 950,
          completedAt: 950,
          leaseOwner: 'code-reviewer',
          ...(chatId ? { chatId } : {}),
        },
      },
    ], 'test:plant-audited');
    if (signed) plantBoardPass(id, null);
    return wtPath;
  }

  // The board's own PASS: a reviewer other than the implementer signed it on the revision it passed.
  function plantBoardPass(id, artifactRevision, signedBy = 'code-reviewer') {
    sg.commit([{
      op: 'set',
      path: `workflowChecks/${id}`,
      value: {
        schema: 'workflow-checks/v1',
        cardId: id,
        checks: { audit: { status: 'passed', signedBy, artifactRevision, at: now } },
        updatedAt: now,
        updatedBy: 'test',
      },
    }], 'test:plant-pass');
  }

  function drive() {
    return service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });
  }

  function checksOf(id) {
    return sg.get(`workflowChecks/${id}`)?.checks ?? {};
  }

  function reviewWith(id, paths = []) {
    return service.reviewCardCommitForCard({
      cardId: id,
      commitReview: { paths, message: { subject: 'feat(backend): add the change' } },
    }, {});
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-decision-'));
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

  it('holds a code card with changes after its audit PASS for the orchestrator, which owns the named wait', async () => {
    createService();
    plantAuditedCard('code');

    await drive();

    let card = service.getCard('code');
    assert.equal(card.columnId, 'quality-audit', 'the card is not closed before the commit decision');
    assert.equal(card.metadata.commitDecisionPending.runId, 'run-code');
    let waiting = deriveWorkflowWaiting(card, { now });
    assert.equal(waiting?.owner, 'orchestrator');
    assert.equal(waiting?.reason, 'commit_decision');
  });

  it('completes an audited task once without a Git request and rejects a worker decision', async t => {
    createService({ ahead: 0 });
    plantAuditedCard('explicit');
    plantBoardPass('explicit', await contentRevisionOf('explicit'));
    await drive();
    let args = { cardId: 'explicit', reason: 'Read-only result delivered' };
    let worker = { principal: agentPrincipal({ slug: 'worker' }) };
    let wake = t.mock.method(service.reconcileTick, 'requestTick');
    service.reconcileTick.start();
    try {
      assert.equal((await service.completeCard(args, worker)).ok, false);
      assert.equal(wake.mock.callCount(), 0);
      let decision = await service.completeCard(args);
      assert.equal(decision.ok, true, decision.reason);
      assert.equal(decision.commitDecision.decision, 'no_commit');
      assert.equal((await service.completeCard(args)).idempotent, true);
      assert.equal(wake.mock.callCount(), 1, 'only the accepted decision wakes the scheduler');
    } finally {
      service.reconcileTick.stop();
    }
    await drive();
    let card = service.getCard('explicit');
    assert.equal(card.columnId, 'done');
    assert.equal((await service.completeCard(args)).idempotent, true);
    assert.equal(service.getCard('explicit').version, card.version);
  });

  it('rejects a stale PASS, untrusted commit evidence and another agent making a decision', async () => {
    createService();
    let dir = plantAuditedCard('drift');
    plantBoardPass('drift', await contentRevisionOf('drift'));
    await drive();
    let card = service.getCard('drift');
    let args = { cardId: card.id, reason: 'Reviewed' };
    let other = { principal: agentPrincipal({ slug: 'another-worker' }) };
    let publication = { commits: [{ sha: 'fake', at: now + 1 }] };
    service.createOrUpdateCard({ id: card.id, metadata: { publication } }, other.principal);
    assert.equal(service.getCard(card.id).metadata.publication, undefined);
    assert.equal((await service.commitCardForCard({ ...args, decision: 'no_commit' }, other)).error, 'orchestrator_required');
    fs.writeFileSync(path.join(dir, 'late.txt'), 'new input');
    assert.equal((await service.completeCard(args)).error, 'audit_required');
    let legacy = await service.commitCardForCard({ ...args, decision: 'no_commit' });
    assert.equal(legacy.error, 'audit_required');
    assert.equal(service.getCard(card.id).metadata.commitDecision, undefined);
  });

  it('closes once from the approved commit list without launching another executor', async () => {
    createService();
    for (let count of [1, 2]) {
      let id = 'recorded-' + count;
      plantAuditedCard(id);
      plantBoardPass(id, await contentRevisionOf(id));
      await drive();
      let card = service.getCard(id);
      let runCount = service.getRunsForCard(id).length;
      let commits = Array.from({ length: count }, (_, i) => ({
        sha: String(i + 1).repeat(40), at: now++, approvalId: 'approval-' + i,
      }));
      let metadata = { ...card.metadata, publication: { commits } };
      sg.commit([{ op: 'set', path: 'workflowCards/' + id, value: { ...card, metadata } }], 'test:approved');
      let args = { cardId: id, reason: 'Verified' };
      let context = { principal: agentPrincipal({ slug: 'orchestrator' }) };
      let result = await service.completeCard(args, context);
      assert.deepEqual(result.commitDecision?.commits, commits.map(entry => entry.sha));
      await drive();
      assert.equal(service.getCard(id).columnId, 'done');
      assert.equal((await service.completeCard(args, context)).idempotent, true);
      assert.equal(service.getRunsForCard(id).length, runCount);
    }
  });

  it('asks for a close decision on a card without changes after its audit PASS', async () => {
    createService({ ahead: 0 });
    plantAuditedCard('no-code');

    await drive();

    assert.equal(service.getCard('no-code').columnId, 'quality-audit', 'the board does not close it by itself');
    assert.equal(service.getCard('no-code').metadata.commitDecisionPending.runId, 'run-no-code');

    let decision = await service.commitCardForCard({ cardId: 'no-code', decision: 'no_commit', reason: 'nothing changed' }, {});
    assert.equal(decision.ok, true, decision.reason);
    await drive();

    assert.equal(service.getCard('no-code').columnId, 'done');
  });

  it('closes a held card with the orchestrator no-commit decision and its reason', async () => {
    createService();
    plantAuditedCard('declined');
    await drive();

    let decision = await service.commitCardForCard({ cardId: 'declined', decision: 'no_commit', reason: 'docs only, nothing to ship' }, {});
    assert.equal(decision.ok, true);
    await drive();

    let card = service.getCard('declined');
    assert.equal(card.columnId, 'done');
    assert.equal(card.metadata.commitDecision.decision, 'no_commit');
    assert.equal(card.metadata.commitDecision.reason, 'docs only, nothing to ship');
    let closing = service.listWorkflowEvents({ cardId: 'declined' }).events.find(event => event.toColumnId === 'done');
    assert.match(closing.reason, /no commit: docs only, nothing to ship/);
  });

  it('refuses a no-commit decision without a reason, and a finish decision before any commit landed', async () => {
    createService();
    plantAuditedCard('undecided');
    await drive();

    assert.equal((await service.commitCardForCard({ cardId: 'undecided', decision: 'no_commit' }, {})).error, 'reason_required');
    assert.equal((await service.commitCardForCard({ cardId: 'undecided', decision: 'finish' }, {})).error, 'no_commits_recorded');
    assert.equal(service.getCard('undecided').columnId, 'quality-audit');
  });

  it('accepts the board PASS of a reviewer other than the implementer on the same revision', async () => {
    createService();
    plantAuditedCard('board-pass');
    let revision = await contentRevisionOf('board-pass');
    plantBoardPass('board-pass', revision);

    let result = await reviewWith('board-pass');

    assert.equal(result.ok, true, result.reason);
    assert.equal(reviewCalls.at(-1).audit.status, 'approved');
    assert.equal(reviewCalls.at(-1).revision, revision);
  });

  it('refuses the board PASS after the worktree changed since it passed', async () => {
    createService();
    let wtPath = plantAuditedCard('changed');
    let revision = await contentRevisionOf('changed');
    plantBoardPass('changed', revision);
    fs.writeFileSync(path.join(wtPath, 'late.txt'), 'changed after the audit\n');

    let result = await reviewWith('changed');

    assert.equal(result.ok, false);
    assert.match(result.reason, /the artifacts changed after the audit/);
  });

  it('never accepts a board PASS signed by an implementer or by the daemon', () => {
    let card = { metadata: { executedByAgents: ['backend-engineer'] } };
    assert.equal(commitAuditOf(card, { audit: { status: 'passed', signedBy: 'backend-engineer', artifactRevision: 'r' } }), null);
    assert.equal(commitAuditOf(card, { audit: { status: 'passed', signedBy: 'daemon', artifactRevision: 'r' } }), null);
    assert.equal(commitAuditOf(card, { audit: { status: 'failed', signedBy: 'code-reviewer', artifactRevision: 'r' } }), null);
    assert.deepEqual(
      commitAuditOf(card, { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r', at: 5 } }),
      { status: 'approved', artifactRevision: 'r', signedBy: 'code-reviewer', source: 'board', at: 5 },
    );
  });

  it('keeps the owner independent audit as the audit the gate reads', () => {
    let owner = { status: 'approved', artifactRevision: 'owner-rev' };
    let card = { metadata: { independentAudit: owner } };
    assert.equal(commitAuditOf(card, { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r' } }), owner);
  });

  it('records an explicit COMPLETION_PROOF: FAIL of the audit run as a failed audit check', async () => {
    createService();
    plantAuditedCard('failed-audit', {
      runFinalText: 'The criterion is not met.\n\nCOMPLETION_PROOF: FAIL the criterion is not met',
      signed: false,
    });

    await drive();

    assert.equal(checksOf('failed-audit').audit.status, 'failed');
    assert.equal(checksOf('failed-audit').audit.runId, 'run-failed-audit');
    assert.equal(service.getCard('failed-audit').columnId, 'quality-audit');
    let recordedAt = checksOf('failed-audit').audit.at;

    await drive();

    assert.equal(checksOf('failed-audit').audit.at, recordedAt, 'a repeated tick keeps the recorded failed audit');
  });

  it('a finish decision closes the card after its commit landed', async () => {
    createService();
    plantAuditedCard('committed');
    await drive();
    let pending = service.getCard('committed').metadata.commitDecisionPending;
    sg.commit([{
      op: 'set',
      path: 'workflowCards/committed',
      value: {
        ...service.getCard('committed'),
        metadata: {
          ...service.getCard('committed').metadata,
          publication: { commits: [{ sha: 'abcdef1234567', at: pending.at + 1, approvalId: 'a1', paths: [] }] },
        },
      },
    }], 'test:record-commit');

    let decision = await service.commitCardForCard({ cardId: 'committed', decision: 'finish' }, {});
    assert.equal(decision.ok, true);
    await drive();

    let card = service.getCard('committed');
    assert.equal(card.columnId, 'done');
    assert.deepEqual(card.metadata.commitDecision.commits, ['abcdef1234567']);
  });

  // A decided card, moved to the publish column, with a later run that raised an escalation.
  async function decideThenEscalate(id, { runStatus, kind }) {
    createService({ ahead: 0 });
    plantAuditedCard(id);
    await drive();
    await service.commitCardForCard({ cardId: id, decision: 'no_commit', reason: 'a report' }, {});
    let card = service.getCard(id);
    let at = card.metadata.commitDecision.at + 1;
    let runId = `run-${id}-later`;
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          columnId: 'commit-publish',
          metadata: {
            ...card.metadata,
            escalation: {
              schema: 'workflow-escalation-state/v1',
              kind,
              lastEscalation: { schema: 'workflow-escalation/v1', kind, runId, raisedAt: at },
              attemptCount: 1,
              firstAt: at,
              lastAt: at,
            },
          },
        },
      },
      {
        op: 'set',
        path: `workflowRuns/${runId}`,
        value: {
          ...sg.get(`workflowRuns/run-${id}`),
          id: runId,
          status: runStatus,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      },
    ], 'test:later-run');
    now += 10;
    await drive();
    return service.getCard(id).columnId;
  }

  it('closes a decided card whose later run failed', async () => {
    assert.equal(await decideThenEscalate('later-failed', { runStatus: 'error', kind: 'needs_decision' }), 'done');
  });

  it('does not report a decided card as stalled, however long it rested in its column', async () => {
    createService({ ahead: 0 });
    plantAuditedCard('rested');
    await drive();
    let card = service.getCard('rested');
    sg.commit([{
      op: 'set',
      path: 'workflowCards/rested',
      value: { ...card, metadata: {
        ...card.metadata,
        enteredColumnAt: 1,
        // The orchestrator turn that made the decision took the PASS return.
        returns: (card.metadata.returns ?? []).map(entry => ({ ...entry, consumedAt: now })),
      } },
    }], 'test:rested');
    now += 10 * 60 * 60_000;
    await service.commitCardForCard({ cardId: 'rested', decision: 'no_commit', reason: 'a report' }, {});
    assert.equal(service.getCard('rested').columnId, 'quality-audit');

    assert.deepEqual(service.escalateStaleCards(DEFAULT_WORKFLOW_BOARD_ID).escalated, []);
    await drive();
    assert.equal(service.getCard('rested').columnId, 'done');
  });

  it('keeps a decided card open for a question raised after the decision', async () => {
    assert.notEqual(await decideThenEscalate('later-asked', { runStatus: 'completed', kind: 'needs_decision' }), 'done');
    assert.notEqual(await decideThenEscalate('later-human', { runStatus: 'error', kind: 'needs_human' }), 'done');
  });

  it('keeps one audit valid for several commits of the same reviewed content, and refuses a later change', async () => {
    createService();
    let wtPath = plantAuditedCard('split');
    fs.writeFileSync(path.join(wtPath, 'first.txt'), 'first\n');
    fs.writeFileSync(path.join(wtPath, 'second.txt'), 'second\n');
    plantBoardPass('split', await contentRevisionOf('split'));

    assert.equal((await reviewWith('split', ['first.txt'])).ok, true);
    assert.equal((await service.commitCardForCard({ cardId: 'split' }, {})).ok, true);
    gitIn(wtPath, ['add', 'first.txt']);
    gitIn(wtPath, ['commit', '-q', '-m', 'feat(backend): first part']);

    let second = await reviewWith('split', ['second.txt']);
    assert.equal(second.ok, true, second.reason);
    assert.equal(reviewCalls.at(-1).revision, reviewCalls[0].revision);

    fs.writeFileSync(path.join(wtPath, 'second.txt'), 'changed after the audit\n');
    let late = await reviewWith('split', ['second.txt']);
    assert.equal(late.ok, false);
    assert.match(late.reason, /the artifacts changed after the audit/);
  });

  it('accepts the owner request_audit of the current content and refuses it after a change', async () => {
    createService();
    let wtPath = plantAuditedCard('owner-audit', { signed: false });
    sg.commit([{
      op: 'set',
      path: 'workflowCards/owner-audit',
      value: {
        ...service.getCard('owner-audit'),
        metadata: {
          ...service.getCard('owner-audit').metadata,
          independentAudit: { status: 'approved', artifactRevision: await contentRevisionOf('owner-audit') },
        },
      },
    }], 'test:owner-audit');

    assert.equal((await reviewWith('owner-audit')).ok, true);

    fs.writeFileSync(path.join(wtPath, 'late.txt'), 'changed after the owner audit\n');
    assert.match((await reviewWith('owner-audit')).reason, /the artifacts changed after the audit/);
  });

  it('wakes the orchestrator on a held card where it rests and closes it once the orchestrator decides', async () => {
    createService();
    plantAuditedCard('woken');
    await drive();

    await service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID });
    assert.equal(service.getCard('woken').columnId, 'quality-audit', 'the wake moves no card');
    assert.ok(service.getCard('woken').metadata.orchestratorTurn, 'the return woke the orchestrator');
    assert.equal(service.getCard('woken').metadata.commitDecisionPending.runId, 'run-woken');

    let decision = await service.commitCardForCard({ cardId: 'woken', decision: 'no_commit', reason: 'docs only' }, {});
    assert.equal(decision.ok, true, decision.reason);
    await drive();

    assert.equal(service.getCard('woken').columnId, 'done');
    assert.equal(service.getCard('woken').metadata.commitDecision.reason, 'docs only');
  });

  it('a tracker revision after the orchestrator decided reopens the card without the stale decision closing it', async () => {
    createService();
    plantAuditedCard('revised');
    await drive();
    let decision = await service.commitCardForCard({ cardId: 'revised', decision: 'no_commit', reason: 'docs only' }, {});
    assert.equal(decision.ok, true, decision.reason);

    await service.applyInputRevision({ cardId: 'revised', revision: 1, description: 'Changed work item.' }, {});
    await drive();

    let card = service.getCard('revised');
    assert.notEqual(card.columnId, 'done', 'the decision of the older revision does not close the reopened card');
    assert.equal(card.metadata.commitDecision, undefined, 'the older decision is dropped on replan');
    assert.equal(card.metadata.commitDecisionPending, undefined, 'the older commit wait is dropped on replan');
  });

  it('an input revision keeps the commit hold, so the orchestrator decides the revised card', async () => {
    createService();
    plantAuditedCard('held');
    await drive();
    await service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID });
    let hold = service.getCard('held').metadata.commitDecisionPending;
    assert.equal(hold.runId, 'run-held');
    let held = service.getCard('held');
    sg.commit([{
      op: 'set',
      path: 'workflowCards/held',
      value: {
        ...held,
        columnId: 'needs-decision',
        metadata: { ...held.metadata, plan: { steps: ['previous plan'] } },
      },
    }], 'test:held-plan');

    let revision = await service.applyInputRevision({ cardId: 'held', revision: 1, description: 'Changed work item.' }, {});
    assert.equal(revision.ok, true, revision.reason);

    let card = service.getCard('held');
    assert.deepEqual(card.metadata.commitDecisionPending, hold, 'the commit hold is unchanged');
    assert.equal(card.metadata.plan, undefined, 'the plan is replanned');
    assert.equal(card.columnId, 'ready', 'the orchestrator takes the revised card');
    assert.equal(resolveTaskScope({
      role: 'orchestrator',
      stage: 'orchestrate',
      workItem: { id: 'held', commitDecisionPending: Boolean(card.metadata.commitDecisionPending) },
    }).commitDecisionCardId, 'held');
  });

  it('an input revision of a card without a commit hold replans it as before', async () => {
    createService();
    plantAuditedCard('plain');
    let plain = service.getCard('plain');
    sg.commit([{
      op: 'set',
      path: 'workflowCards/plain',
      value: {
        ...plain,
        columnId: 'needs-decision',
        metadata: { ...plain.metadata, plan: { steps: ['previous plan'] } },
      },
    }], 'test:plain-plan');

    let revision = await service.applyInputRevision({ cardId: 'plain', revision: 1, description: 'Changed work item.' }, {});
    assert.equal(revision.ok, true, revision.reason);

    let card = service.getCard('plain');
    assert.equal(card.metadata.plan, undefined, 'the plan is replanned');
    assert.equal(card.columnId, 'ready', 'the card goes to the orchestrator');
    assert.equal(card.metadata.commitDecisionPending, undefined);
    assert.equal(resolveTaskScope({
      role: 'orchestrator',
      stage: 'orchestrate',
      workItem: { id: 'plain', commitDecisionPending: Boolean(card.metadata.commitDecisionPending) },
    }).commitDecisionCardId, null);
  });

  it('reports every commit of a finish decision, or the reason of a no-commit decision, in the tracker output', async () => {
    createService();
    plantAuditedCard('reported');
    await drive();
    let card = service.getCard('reported');
    let publication = {
      branch: 'agent-portal/reported',
      baseRef: 'main',
      commits: [
        { sha: '1111111111111aaaa', subject: 'feat: a', paths: ['src/a.js'], approvalId: 'a1', at: 1 },
        { sha: '2222222222222bbbb', subject: 'feat: b', paths: ['src/b.js'], approvalId: 'a2', at: 2 },
      ],
    };
    sg.commit([{
      op: 'set',
      path: 'workflowCards/reported',
      value: {
        ...card,
        columnId: 'done',
        metadata: {
          ...card.metadata,
          publication,
          commitDecision: { decision: 'committed', commits: publication.commits.map(entry => entry.sha), runId: 'run-reported', by: 'orchestrator', at: 3 },
        },
      },
    }], 'test:reported');
    let dispatcher = createBoardDispatcher({ service, sourceId: 'tracker-test' });

    let committed = await dispatcher.status('reported');
    assert.equal(committed.state, 'done');
    assert.match(committed.output, /commits 111111111111, 222222222222 on agent-portal\/reported \(base main\)/);

    sg.commit([{
      op: 'set',
      path: 'workflowCards/reported',
      value: {
        ...service.getCard('reported'),
        metadata: {
          ...service.getCard('reported').metadata,
          commitDecision: { decision: 'no_commit', reason: 'docs only, nothing to ship', runId: 'run-reported', by: 'orchestrator', at: 4 },
        },
      },
    }], 'test:reported-no-commit');
    let declined = await dispatcher.status('reported');
    assert.match(declined.output, /; no commit: docs only, nothing to ship/);
  });

  it('reads the newest independent PASS for the revision, the owner audit or the board PASS', () => {
    let owner = { status: 'approved', artifactRevision: 'r', completedAt: 100 };
    let card = { metadata: { independentAudit: owner, executedByAgents: ['backend-engineer'] } };
    let boardOlder = { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r', at: 50 } };
    let boardNewer = { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r', at: 200 } };
    assert.equal(commitAuditOf(card, boardOlder, 'r'), owner);
    assert.equal(commitAuditOf(card, boardNewer, 'r').source, 'board');
    assert.equal(commitAuditOf(card, boardNewer, 'r').at, 200);
  });

  it('the owner audit of another revision does not stand in for a board PASS of the revision', () => {
    let card = { metadata: { independentAudit: { status: 'approved', artifactRevision: 'owner-rev', completedAt: 300 } } };
    let checks = { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r', at: 200 } };
    assert.equal(commitAuditOf(card, checks, 'r').source, 'board');
    assert.equal(commitAuditOf(card, checks, 'owner-rev').artifactRevision, 'owner-rev');
  });
});
