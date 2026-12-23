import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';

// The audit verdict of a finished audit run decides the card's audit check. The newest explicit verdict for the
// current revision wins over an earlier signature, and a report that carries both PASS and FAIL is no verdict.
describe('the newest explicit audit verdict decides the audit check', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;

  function initRepo(dir) {
    fs.mkdirSync(dir, { recursive: true });
    let git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git(['init', '-q', '-b', 'main']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-q', '--allow-empty', '-m', 'init']);
  }

  function headOf(dir) {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  }

  function createService() {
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
        reviewCardCommit: async () => ({ ok: false, revalidate: true, reason: 'not under test' }),
        verifyStoredCommitApproval: async () => null,
        preserveCardEvidence: async () => ({ ok: true, dir: null, paths: [] }),
        commitWorktree: async () => ({ ok: true, committed: true, sha: 'abc1234', paths: [] }),
        mergeWorktree: async () => ({ ok: true, merged: true }),
        removeWorktree: async () => ({ ok: true }),
        reapOrphanWorktrees: async () => [],
        branchAheadOfBase: async () => ({ ok: true, count: 1 }),
      },
      probeReleaseGate: () => ({ available: true, hasDiff: false, hygiene: true }),
    });
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' });
  }

  // A card in quality-audit with an isolated worktree and a finished audit run by the reviewer agent, whose final
  // answer is `runFinalText`.
  async function plantAuditedCard(id, runFinalText) {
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
    initRepo(wtPath);
    let chat = sg.createChat({ name: `audit ${id}` });
    sg.appendChatMessage(chat.id, { role: 'agent', taskId: `task-${id}`, text: runFinalText });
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
            executedByAgents: ['backend-engineer'],
            worktree: { path: wtPath, branch: `agent-portal/${id}`, baseRef: 'main', baseSha: headOf(wtPath), repoRoot: tmpDir },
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
          chatId: chat.id,
          startedAt: 900,
          updatedAt: 950,
          completedAt: 950,
          leaseOwner: 'code-reviewer',
          auditRevision: {
            artifactRevision: await workingContentRevision(wtPath, headOf(wtPath)),
            scopeRevision: scopeRevision(card),
          },
        },
      },
    ], 'test:plant-audited');
    return wtPath;
  }

  // The board's PASS of an earlier revision, signed by the reviewer before the audit run finished.
  function plantEarlierPass(id, artifactRevision, at = 800) {
    sg.commit([{
      op: 'set',
      path: `workflowChecks/${id}`,
      value: {
        schema: 'workflow-checks/v1',
        cardId: id,
        checks: { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision, at } },
        updatedAt: at,
        updatedBy: 'test',
      },
    }], 'test:plant-earlier-pass');
  }

  function drive() {
    return service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });
  }

  function auditOf(id) {
    return sg.get(`workflowChecks/${id}`)?.checks?.audit;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-verdict-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    createService();
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a later explicit FAIL on a new revision wins over an earlier independent PASS', async () => {
    await plantAuditedCard(
      'later-fail', 'The criterion is not met.\n\nCOMPLETION_PROOF: FAIL the criterion is not met',
    );
    plantEarlierPass('later-fail', 'earlier-revision');

    await drive();

    assert.equal(auditOf('later-fail').status, 'failed');
    assert.equal(auditOf('later-fail').runId, 'run-later-fail');
    assert.equal(service.getCard('later-fail').metadata?.commitDecisionPending, undefined, 'a failed audit is not held for commit');
    assert.equal(service.getCard('later-fail').columnId, 'quality-audit');
  });

  it('a report that quotes both proof markers is not a PASS', async () => {
    await plantAuditedCard(
      'both-markers',
      'The skill says COMPLETION_PROOF: PASS when every criterion is met.\nMy verdict: COMPLETION_PROOF: FAIL one criterion is open',
    );

    await drive();

    assert.notEqual(auditOf('both-markers')?.status, 'passed');
    assert.equal(service.getCard('both-markers').metadata?.commitDecisionPending, undefined);
    assert.equal(service.getCard('both-markers').columnId, 'quality-audit');
  });

  it('reads an audit report that quotes a blocked marker and ends with completed as its PASS', async () => {
    await plantAuditedCard(
      'audit-shape',
      'Finding: the report quotes `WORKFLOW_RESULT: blocked` as an example of a bad report.\n\nCOMPLETION_PROOF: PASS\n\nWORKFLOW_RESULT: completed',
    );

    await drive();

    assert.equal(auditOf('audit-shape')?.status, 'passed');
  });

  it('a newer explicit PASS of the reviewer records the signature on the current revision', async () => {
    let wtPath = await plantAuditedCard('new-pass', 'Every criterion is met.\n\nCOMPLETION_PROOF: PASS');
    plantEarlierPass('new-pass', 'earlier-revision');

    await drive();

    assert.equal(auditOf('new-pass').status, 'passed');
    assert.equal(auditOf('new-pass').artifactRevision, await workingContentRevision(wtPath, headOf(wtPath)));
    assert.notEqual(auditOf('new-pass').artifactRevision, 'earlier-revision');
  });

  it('keeps a subsequent independent signature without rebinding a stale audit run', async () => {
    let repo = await plantAuditedCard('later-signature', 'COMPLETION_PROOF: PASS');
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'new content');
    let revision = await workingContentRevision(repo, headOf(repo));
    plantEarlierPass('later-signature', revision, 1000);
    await drive();
    assert.equal(auditOf('later-signature').artifactRevision, revision);
    assert.equal(auditOf('later-signature').at, 1000);
    assert.equal(service.getCard('later-signature').metadata?.resultAudit, undefined);
  });

  it('takes no verdict from an execute run of a role that also audits', async () => {
    await plantAuditedCard('execute-by-auditor', 'COMPLETION_PROOF: PASS');
    let run = sg.get('workflowRuns/run-execute-by-auditor');
    sg.commit([{ op: 'set', path: 'workflowRuns/run-execute-by-auditor', value: {
      ...run,
      roleRouting: { stage: 'execute', agent: 'code-reviewer' },
    } }], 'test:execute-by-auditor');
    await drive();
    assert.equal(auditOf('execute-by-auditor'), undefined);
  });

  it('does not accept PASS from a read-only run that changed its checkout', async () => {
    await plantAuditedCard('changed-readonly', 'COMPLETION_PROOF: PASS');
    let run = sg.get('workflowRuns/run-changed-readonly');
    sg.commit([{ op: 'set', path: 'workflowRuns/run-changed-readonly', value: {
      ...run, readOnlyCheck: { before: 'before', after: 'after', changed: true },
    } }], 'test:changed-readonly');
    await drive();
    assert.equal(auditOf('changed-readonly'), undefined);
    assert.equal(service.getCard('changed-readonly').metadata?.commitDecisionPending, undefined);
  });
});
