import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { reviewedCommitMessage } from '../../src/node/workflow-commit-gate.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { __testing as worktreeTesting } from '../../src/node/workflow-worktree.js';

// A captured-call stub for the worktree git ops, so these tests exercise the SERVICE's orchestration of
// the worktree lifecycle (provision on dispatch, commit+merge+cleanup at publish, conflict park, reaper)
// without spawning real git — the real git behavior is covered by workflow-worktree.test.js.
function makeWorktreeStub(overrides = {}) {
  let calls = [];
  let base = {
    isGitRepo: async () => true,
    provisionWorktree: async ({ cardId, repoRoot, worktreeRoot }) => {
      calls.push({ op: 'provision', cardId, repoRoot, worktreeRoot });
      return {
        ok: true, path: `/wt/${cardId}`, branch: `agent-portal/${cardId}`,
        baseRef: 'main', baseSha: 'deadbeef', reused: false,
      };
    },
    runCommitReviewChecks: async () => ({
      artifacts: { ok: true, detail: 'stub' },
    }),
    reviewCardCommit: async ({ targetBranch, reviewChecks }) => {
      calls.push({ op: 'review', targetBranch });
      return {
        ok: true, committable: true, paths: ['src/x.js'], leftOutside: [],
        approval: { targetBranch, baseSha: 'deadbeef', stagedTree: 'tree1', paths: ['src/x.js'], checks: reviewChecks },
      };
    },
    verifyStoredCommitApproval: async ({ approval }) => (approval ? null : 'no commit approval is recorded'),
    commitWorktree: async ({ worktreePath, repoRoot, baseRef, approval, title }) => {
      calls.push({ op: 'commit', worktreePath, repoRoot, baseRef, approval, title });
      return { ok: true, committed: true, sha: 'c0ffee', paths: ['src/x.js'], leftOutside: [], checks: approval?.checks ?? null };
    },
    preserveCardEvidence: async ({ paths }) => {
      calls.push({ op: 'preserve', paths });
      return { ok: true, dir: paths.length ? '/evidence/card' : null, paths };
    },
    mergeWorktree: async ({ branch, message }) => {
      calls.push({ op: 'merge', branch, message });
      return { ok: true, merged: true, sha: 'mergedsha' };
    },
    removeWorktree: async (args) => {
      calls.push({ op: 'remove', ...args });
      return { ok: true };
    },
    reapOrphanWorktrees: async () => { calls.push({ op: 'reap' }); return []; },
  };
  return { stub: { ...base, ...overrides }, calls };
}

describe('per-card worktree isolation (service wiring)', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let calls;
  let stub;
  let service;
  let ledgerCalls;

  function makeLedgerProxy() {
    ledgerCalls = [];
    let taskSeq = 0;
    return {
      requestFromChild: async (server, _method, payload) => {
        ledgerCalls.push({ server, payload });
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: 'ok' }] };
        let taskId = `${(++taskSeq).toString().padStart(8, '0')}-0000-4000-8000-000000000000`;
        return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-isolation-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    ({ stub, calls } = makeWorktreeStub());
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: (prefix) => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: makeLedgerProxy(),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      worktreeOps: stub,
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function autonomous(globalParallelLimit = 1) {
    // publishMode after_audit delegates the publish (commit + merge + close) to the board's autonomous tail.
    service.updateWorkflowBoard(
      { mode: 'autonomous', automation: { publishMode: 'after_audit', worktreeIsolation: true, globalParallelLimit } }, { gatedBy: 'board.control' },
    );
  }

  function createCard(id, columnId, extra = {}) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId,
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      acceptanceCriteria: ['Done'],
      actor: 'test',
      ...extra,
    }).card;
  }

  function lastDelegateCwd() {
    let call = ledgerCalls.filter(c => c.server === 'agent-pool' && c.payload?.name === 'delegate_task').at(-1);
    return call?.payload?.arguments?.cwd ?? null;
  }

  function lastDelegateArgs() {
    let call = ledgerCalls.filter(c => c.server === 'agent-pool' && c.payload?.name === 'delegate_task').at(-1);
    return call?.payload?.arguments ?? null;
  }

  // Plant a card already in commit-publish with its floor checks signed and an isolated worktree, mirroring
  // a card the release tail is about to publish.
  function plantPublishCard(id, { worktree = true, approved = true } = {}) {
    createCard(id, 'in-progress', { assignedAgent: 'release-manager' });
    // Sign the audit/cleanDiff/hygiene floor as an independent reviewer (AUDIT-capable human principal).
    let reviewer = humanPrincipal({ id: 'code-reviewer', label: 'code-reviewer' });
    service.createOrUpdateCard({ cardId: id, checks: { audit: 'passed', cleanDiff: 'passed', hygiene: 'passed' } }, reviewer);
    let card = service.getCard(id);
    let metadata = { ...card.metadata };
    if (worktree) {
      metadata.worktree = {
        path: `/wt/${id}`, branch: `agent-portal/${id}`, baseRef: 'main', baseSha: 'deadbeef',
        repoRoot: tmpDir, provisionedAt: 900,
      };
    }
    if (approved) {
      metadata.commitManifest = ['src/x.js'];
      metadata.commitApproval = {
        targetBranch: 'main', baseSha: 'deadbeef', stagedTree: 'tree1', paths: ['src/x.js'], reviewedAt: 900,
        checks: { artifacts: { ok: true }, stagedStat: { ok: true } },
      };
    }
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: { ...card, columnId: 'commit-publish', lifecycle: 'idle', metadata } },
      { op: 'set', path: `workflowRuns/run-${id}`, value: {
        schema: 'workflow-run/v1', id: `run-${id}`, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: 'completed', taskIds: [`task-${id}`], startedAt: 900, updatedAt: 950, completedAt: 950, leaseOwner: 'code-reviewer',
      } },
    ], 'test:plant-publish');
    return id;
  }

  function drive() {
    return service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );
  }

  it('provisions a worktree on dispatch and routes the run cwd into it', async () => {
    autonomous();
    let baseFile = path.join(tmpDir, 'src/x.js');
    let card = createCard('exec-1', 'in-progress', { files: [baseFile] });
    assert.equal(card.metadata?.worktree, undefined, 'no worktree before the first run');

    await service.orchestrateWorkItem({ cardId: 'exec-1', force: true });

    assert.ok(calls.some(c => c.op === 'provision' && c.cardId === 'exec-1'), 'provisionWorktree was called');
    let after = service.getCard('exec-1');
    assert.equal(after.metadata.worktree.path, '/wt/exec-1', 'the worktree record is persisted on the card');
    assert.equal(after.metadata.worktree.branch, 'agent-portal/exec-1');
    assert.equal(lastDelegateCwd(), '/wt/exec-1', 'the delegated run executes in the worktree, not the shared tree');
    let delegateArgs = lastDelegateArgs();
    assert.deepEqual(delegateArgs.files, ['/wt/exec-1/src/x.js'], 'file hints point at the worktree copy');
    assert.equal(delegateArgs.prompt.includes(`- /wt/exec-1/src/x.js`), true, 'prompt ownership scope points at the worktree copy');
    assert.equal(delegateArgs.prompt.includes(baseFile), false, 'prompt does not hand the worker a base-tree edit target');
  });

  it('provisions in the configured workspace root, and names the copy the card had', async () => {
    autonomous(2);
    let inputs = [];
    let { provisionWorktree } = stub;
    stub.provisionWorktree = (input) => {
      inputs.push(input);
      return provisionWorktree(input);
    };
    createCard('exec-plain', 'in-progress');
    await service.orchestrateWorkItem({ cardId: 'exec-plain', force: true });
    let outer = path.dirname(tmpDir);
    sg.setSettings({ workspaceLifecycle: { roots: [path.join(outer, 'other-projects'), outer] } }, 'test');
    createCard('exec-managed', 'in-progress');
    let { run } = await service.orchestrateWorkItem({ cardId: 'exec-managed', force: true });
    sg.commit([
      { op: 'set', path: `workflowRuns/${run.id}`, value: { ...run, status: 'completed', completedAt: 1001 } },
    ], 'test:finish-managed-run');
    // A policy change between runs must preserve the directory holding the first run's work.
    service.updateWorkflowBoard({ patch: { automation: { worktreeIsolation: false } }, reason: 'Use project directory' });
    await service.orchestrateWorkItem({ cardId: 'exec-managed', force: true });
    assert.deepEqual(inputs.slice(0, 2).map(input => [input.cardId, input.projectsRoot, input.recordedPath]), [
      ['exec-plain', null, null],
      ['exec-managed', outer, null],
    ]);
    assert.equal(inputs.at(-1).recordedPath, '/wt/exec-managed');
  });

  it('does not redirect an existing binding into the project directory when Git is unavailable', async () => {
    stub.isGitRepo = async () => false;
    let card = createCard('missing-base', 'in-progress');
    let worktree = { path: '/wt/missing-base', branch: 'agent-portal/missing-base', repoRoot: tmpDir };
    sg.commit([{ op: 'set', path: `workflowCards/${card.id}/metadata/worktree`, value: worktree }], 'test:binding');
    let result = await service.orchestrateWorkItem({ cardId: card.id, force: true });
    assert.equal(result.run.status, 'failed');
    assert.equal(lastDelegateArgs(), null);
    assert.equal(service.getCard(card.id).metadata.worktree.path, worktree.path);
  });

  it('records submodule work that provisioning set aside on the card', async () => {
    autonomous();
    let provisionWorktree = stub.provisionWorktree;
    stub.provisionWorktree = async input => ({
      ...await provisionWorktree(input),
      submoduleNotices: ['submodule vendor/lib: earlier work is on branch kept'],
    });
    createCard('exec-kept', 'in-progress', { files: ['src/x.js'] });
    await service.orchestrateWorkItem({ cardId: 'exec-kept', force: true });
    let returns = service.getCard('exec-kept').metadata.returns;
    assert.equal(returns.filter(event => event.detail.includes('vendor/lib: earlier work is on branch kept')).length, 1);
  });

  it('uses stable neutral branches for provider-bearing tracker IDs and preserves neutral names', () => {
    let branch = worktreeTesting.branchFor('agent-portal', 'tracker-codex-task-9');
    assert.match(branch, /^agent-portal\/card-[a-f0-9]{20}$/);
    assert.equal(worktreeTesting.branchFor('agent-portal', 'tracker-codex-task-9'), branch);
    assert.notEqual(worktreeTesting.branchFor('agent-portal', 'tracker-codex-task-10'), branch);
    assert.equal(worktreeTesting.branchFor('agent-portal', 'tracker-task-9'), 'agent-portal/tracker-task-9');
    assert.equal(worktreeTesting.branchFor('agent-portal', 'exec-1'), 'agent-portal/exec-1');
  });

  it('blocks dispatch when required Git worktree provisioning fails and records the reason', async () => {
    autonomous();
    stub.provisionWorktree = async () => ({ ok: false, error: 'git worktree add failed: hook rejected branch' });
    createCard('exec-fail', 'in-progress', { files: ['src/x.js'] });

    let result = await service.orchestrateWorkItem({ cardId: 'exec-fail', force: true });

    assert.equal(lastDelegateArgs(), null, 'no worker runs in the shared checkout');
    assert.match(service.getCard('exec-fail').metadata.worktreeError.reason, /hook rejected branch/);
    assert.equal(result.run.status, 'failed');
    assert.match(JSON.stringify(result), /required Git worktree|hook rejected branch/);
  });

  it('ends the message with the reason, so that a command in it can be copied', async () => {
    autonomous();
    let command = "git push '/base' 'abc:refs/heads/rescued-abc'";
    stub.provisionWorktree = async () => ({ ok: false, error: `work is left. To save it:\n${command}` });
    createCard('exec-fail', 'in-progress', { files: ['src/x.js'] });
    let result = await service.orchestrateWorkItem({ cardId: 'exec-fail', force: true });
    let messages = JSON.stringify(result).split('required Git worktree').slice(1);
    assert.ok(messages.length);
    for (let message of messages) assert.ok(message.split(command)[1]?.startsWith('"'), message.slice(0, 300));
  });

  it('allows pure read-only dispatch without provisioning a worktree', async () => {
    autonomous();
    createCard('read-only', 'in-progress', { files: ['src/x.js'] });
    await service.orchestrateWorkItem({ cardId: 'read-only', read_only: true, force: true });
    assert.equal(calls.some(c => c.op === 'provision'), false);
    assert.equal(lastDelegateCwd(), tmpDir);
  });

  for (let [column, agent, stage] of [
    ['in-progress', 'backend-engineer', 'execute'],
    ['quality-audit', 'code-reviewer', 'audit'],
  ]) {
    it(`pins plan-mode research on ${stage} without creating a card branch`, async () => {
      autonomous();
      let { wtDir, headSha } = commitOnReviewedBase('research', 'Research input');
      sg.commit([{
        op: 'set', path: 'projects/research', value: { name: 'Research', path: wtDir },
      }], 'test:register-project');
      createCard('research', column, {
        kind: 'research',
        assignedAgent: agent,
        approvalMode: 'plan',
        projectId: 'research',
      });

      let { run } = await service.orchestrateWorkItem({ cardId: 'research', force: true });

      assert.equal(calls.some(call => call.op === 'provision'), false);
      assert.equal(lastDelegateArgs().stage, stage);
      assert.equal(lastDelegateArgs().read_only, true);
      assert.equal(lastDelegateCwd(), wtDir);
      assert.equal(run.readOnlyCheck.before, headSha);
    });
  }

  it('allows non-Git dispatch and routes isolated execution ahead of a cwd override', async () => {
    autonomous(2);
    stub.isGitRepo = async () => false;
    createCard('non-git', 'in-progress', { files: ['src/x.js'] });
    await service.orchestrateWorkItem({ cardId: 'non-git', force: true });
    assert.equal(lastDelegateCwd(), tmpDir);
    assert.equal(calls.some(c => c.op === 'provision'), false);

    // Repo detection is memoized, so use a different base directory for the Git card.
    stub.isGitRepo = async () => true;
    createCard('git-cwd', 'in-progress', { cwd: path.join(tmpDir, 'git'), files: ['src/x.js'] });
    await service.orchestrateWorkItem({ cardId: 'git-cwd', cwd: tmpDir, force: true });
    assert.equal(lastDelegateCwd(), '/wt/git-cwd');
  });

  it('provisions no worktree for an orchestrator turn: it plans in the project tree, the execute stage gets the worktree', async () => {
    autonomous();
    createCard('orch-1', 'ready', { files: ['src/y.js'] });

    await service.orchestrateWorkItem({ cardId: 'orch-1', force: true });

    assert.equal(calls.some(c => c.op === 'provision' && c.cardId === 'orch-1'), false,
      'the orchestrator does not change the tree, so it needs no isolated worktree');
    assert.equal(service.getCard('orch-1').metadata?.worktree, undefined);
    assert.equal(lastDelegateCwd(), tmpDir, 'the project session always runs in the project root, where it is stored');
    assert.equal(lastDelegateArgs().stage, 'orchestrate');
  });

  it('does NOT provision a worktree outside autonomous mode (shared-tree fallback)', async () => {
    service.updateWorkflowBoard({ mode: 'armed' }, { gatedBy: 'board.control' });
    createCard('exec-armed', 'in-progress', { files: ['src/x.js'] });

    await service.orchestrateWorkItem({ cardId: 'exec-armed', force: true });

    assert.equal(calls.some(c => c.op === 'provision'), false, 'no worktree provisioned in armed mode');
    assert.equal(service.getCard('exec-armed').metadata?.worktree, undefined);
    assert.equal(lastDelegateCwd(), tmpDir, 'the run uses the shared project tree');
  });

  it('uses the project directory by default', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    createCard('ordinary', 'in-progress', { files: ['src/x.js'] });
    await service.orchestrateWorkItem({ cardId: 'ordinary', force: true });
    assert.equal(lastDelegateCwd(), tmpDir);
    assert.equal(calls.some(call => call.op === 'provision'), false);
  });

  it('does NOT provision when isolation is disabled per board', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { worktreeIsolation: false } }, { gatedBy: 'board.control' });
    createCard('exec-off', 'in-progress', { files: ['src/x.js'] });

    await service.orchestrateWorkItem({ cardId: 'exec-off', force: true });

    assert.equal(calls.some(c => c.op === 'provision'), false, 'isolation off → no worktree');
    assert.equal(lastDelegateCwd(), tmpDir);
  });

  it('stores the /commit review approval; the release tail never reviews, commits or merges', async () => {
    autonomous();
    plantPublishCard('review-first', { approved: false });

    let reviewed = await service.reviewCardCommitForCard({
      cardId: 'review-first',
      commitReview: { paths: ['src/x.js'], message: { subject: 'feat(x): add the x module' } },
    });
    assert.equal(reviewed.committable, true);
    let stored = service.getCard('review-first').metadata;
    assert.deepEqual(stored.commitManifest, ['src/x.js']);
    assert.equal(stored.commitApproval.targetBranch, 'main');
    assert.equal(stored.commitReview.committable, true);

    calls.length = 0;
    await drive();
    assert.equal(calls.some(c => c.op === 'review'), false, 'the release tail does not review or approve');
    assert.equal(calls.some(c => c.op === 'commit' || c.op === 'merge'), false, 'the release tail never commits or merges');
  });

  it('refuses to commit or merge a card whose review stored no approval', async () => {
    autonomous();
    plantPublishCard('no-review', { approved: false });

    let result = await service.commitCardForCard({ cardId: 'no-review' });
    assert.equal(result.ok, false);
    assert.equal(calls.some(c => c.op === 'commit'), false, 'nothing is committed without an approval');
    assert.equal(calls.some(c => c.op === 'merge'), false, 'nothing is merged without an approval');
    assert.equal(service.getCard('no-review').columnId, 'commit-publish');
  });

  // A commit stub whose sha follows the call count, so each commit is distinguishable.
  function rebuildWithCommitStub({ real = false } = {}) {
    ({ stub, calls } = makeWorktreeStub({
      commitWorktree: async ({ worktreePath, approval, title }) => {
        calls.push({ op: 'commit', worktreePath, approval, title });
        if (real) {
          let git = (...args) => execFileSync('git', [
            '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
            '-c', 'commit.gpgsign=false', ...args,
          ], { cwd: worktreePath, encoding: 'utf8' }).trim();
          git('add', '--', ...approval.paths);
          git('commit', '-q', '-m', reviewedCommitMessage(approval, 'pub-retry'));
          return { ok: true, committed: true, sha: git('rev-parse', 'HEAD'), paths: approval.paths };
        }
        let sha = `commit${calls.filter(c => c.op === 'commit').length}`;
        return { ok: true, committed: true, sha, paths: approval.paths, leftOutside: [], checks: approval.checks };
      },
    }));
    service = createWorkflowBoardService({
      stateGraph: sg, now: () => now++, makeId: (prefix) => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir, proxyManager: makeLedgerProxy(),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      worktreeOps: stub,
    });
    autonomous();
  }

  // Replace the stored /commit review of a card, as a fresh review of new staged content would.
  function reviewAgain(id, paths, stagedTree) {
    let card = service.getCard(id);
    let approval = { ...card.metadata.commitApproval, stagedTree, paths, reviewedAt: card.metadata.commitApproval.reviewedAt + 1 };
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: {
      ...card, metadata: { ...card.metadata, commitManifest: paths, commitApproval: approval },
    } }], 'test:review-again');
  }

  it('commits the reviewed manifest on the card branch and keeps the worktree: no merge, no removal', async () => {
    rebuildWithCommitStub();
    plantPublishCard('pub-ok');

    let result = await service.commitCardForCard({ cardId: 'pub-ok' });

    let card = service.getCard('pub-ok');
    assert.equal(result.ok, true);
    assert.equal(result.commit.sha, 'commit1');
    assert.deepEqual(card.metadata.publication.commits.map(entry => entry.sha), ['commit1']);
    assert.equal(card.metadata.publication.commits[0].base, 'main');
    assert.equal(card.metadata.publication.commits[0].approvalId.length, 16, 'the commit is bound to its approval');
    assert.deepEqual(card.metadata.publication.commits[0].paths, ['src/x.js']);
    assert.deepEqual(calls.map(c => c.op), ['commit'], 'only the commit runs: no merge, no preserve, no remove');
    assert.ok(card.metadata.worktree, 'the worktree survives the commit');
    assert.equal(card.columnId, 'commit-publish', 'the commit does not move the card');
  });

  it('takes a second reviewed commit on the same card, bound to its new approval', async () => {
    rebuildWithCommitStub();
    plantPublishCard('pub-two');
    await service.commitCardForCard({ cardId: 'pub-two' });
    reviewAgain('pub-two', ['src/y.js'], 'tree2');

    let second = await service.commitCardForCard({ cardId: 'pub-two' });

    let commits = service.getCard('pub-two').metadata.publication.commits;
    assert.equal(second.ok, true);
    assert.equal(second.idempotent, false);
    assert.deepEqual(commits.map(entry => entry.sha), ['commit1', 'commit2']);
    assert.notEqual(commits[0].approvalId, commits[1].approvalId);
    assert.deepEqual(commits[1].paths, ['src/y.js']);
    assert.equal(calls.filter(c => c.op === 'commit').length, 2);
    assert.equal(calls.some(c => c.op === 'merge' || c.op === 'remove'), false);
  });

  it('a retry of an already committed approval returns the recorded commit without a second commit', async () => {
    rebuildWithCommitStub({ real: true });
    plantPublishCard('pub-retry');
    let subject = 'feat(x): add the x module';
    let message = reviewedCommitMessage({ message: { subject } }, 'pub-retry');
    let repo = commitOnReviewedBase('pub-retry', message);
    execFileSync('git', ['reset', '--soft', 'HEAD^'], { cwd: repo.wtDir });
    await pointCardAtRepo('pub-retry', repo.wtDir, { ...repo, subject });
    let first = await service.commitCardForCard({ cardId: 'pub-retry' });
    assert.equal(first.ok, true);

    let retry = await service.commitCardForCard({ cardId: 'pub-retry' });

    assert.equal(retry.ok, true);
    assert.equal(retry.idempotent, true);
    assert.equal(retry.commit.sha, first.commit.sha);
    assert.equal(service.getCard('pub-retry').metadata.publication.commits.length, 1, 'no duplicate entry');
    assert.equal(calls.filter(c => c.op === 'commit').length, 1, 'no second commit');
  });

  // A real repository: one commit on top of a reviewed base, carrying the given message.
  function commitOnReviewedBase(id, message) {
    let wtDir = path.join(tmpDir, `${id}-wt`);
    fs.mkdirSync(wtDir);
    let git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: wtDir, encoding: 'utf8' }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(wtDir, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'base');
    let baseSha = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(wtDir, 'x.js'), 'x\n');
    git('add', 'x.js');
    git('commit', '-q', '-m', message);
    return { wtDir, baseSha, headSha: git('rev-parse', 'HEAD'), stagedTree: git('rev-parse', 'HEAD^{tree}') };
  }

  // Points a planted card at a real worktree and the reviewed base, staged tree and message of that repository.
  async function pointCardAtRepo(id, wtDir, { baseSha, stagedTree, subject }) {
    let card = service.getCard(id);
    let branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: wtDir, encoding: 'utf8',
    }).trim();
    let revision = await workingContentRevision(wtDir, baseSha);
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: {
      ...card,
      metadata: {
        ...card.metadata,
        worktree: { ...card.metadata.worktree, path: wtDir, branch, baseSha },
        commitManifest: ['x.js'],
        commitApproval: {
          ...card.metadata.commitApproval, baseSha, stagedTree, paths: ['x.js'], message: { subject },
          artifactRevision: revision,
        },
      },
    } }], 'test:point-at-repo');
    service.createOrUpdateCard({ cardId: id, checks: { audit: {
      status: 'passed', signedBy: 'code-reviewer', artifactRevision: revision,
    } } }, humanPrincipal({ id: 'code-reviewer', label: 'code-reviewer' }));
  }

  it('a commit whose record was lost is recorded on retry: HEAD carries the reviewed tree and message, nothing is committed again', async () => {
    rebuildWithCommitStub();
    plantPublishCard('pub-lost');
    let subject = 'feat(x): add the x module';
    let repo = commitOnReviewedBase('pub-lost', reviewedCommitMessage({ message: { subject } }, 'pub-lost'));
    await pointCardAtRepo('pub-lost', repo.wtDir, { ...repo, subject });

    let result = await service.commitCardForCard({ cardId: 'pub-lost' });

    assert.equal(result.ok, true);
    assert.equal(result.commit.sha, repo.headSha, 'the reviewed commit at HEAD is recorded');
    assert.equal(result.commit.subject, subject);
    assert.deepEqual(service.getCard('pub-lost').metadata.publication.commits.map(entry => entry.sha), [repo.headSha]);
    assert.equal(calls.some(c => c.op === 'commit'), false, 'nothing is committed again');
  });

  it('a hand-made commit with the reviewed tree but another message is not adopted as the reviewed commit', async () => {
    rebuildWithCommitStub();
    plantPublishCard('pub-manual');
    let subject = 'feat(x): add the x module';
    let repo = commitOnReviewedBase('pub-manual', 'chore: a hand-made commit');
    await pointCardAtRepo('pub-manual', repo.wtDir, { ...repo, subject });

    let result = await service.commitCardForCard({ cardId: 'pub-manual' });

    assert.notEqual(result.commit?.sha, repo.headSha, 'the hand-made HEAD is not adopted');
    assert.equal(calls.filter(c => c.op === 'commit').length, 1, 'the reviewed manifest goes through the commit gate');
  });

  it('the agent that implemented a card may neither commit it nor review its commit; the orchestrator may', async () => {
    rebuildWithCommitStub();
    plantPublishCard('pub-exec');
    let card = service.getCard('pub-exec');
    sg.commit([{ op: 'set', path: 'workflowCards/pub-exec', value: {
      ...card,
      metadata: { ...card.metadata, executedByAgents: ['orchestrator', 'coder-1'], implementedByAgents: ['coder-1'] },
    } }], 'test:executor');
    let implementer = agentPrincipal({ slug: 'coder-1' });
    let orchestrator = agentPrincipal({ slug: 'orchestrator' });
    let reviewInput = {
      cardId: 'pub-exec',
      commitReview: { paths: ['src/x.js'], message: { subject: 'feat(x): add the x module' } },
    };

    let refusedCommit = await service.commitCardForCard({ cardId: 'pub-exec' }, { principal: implementer });
    let refusedReview = await service.reviewCardCommitForCard(reviewInput, { principal: implementer });

    assert.equal(refusedCommit.error, 'executor_may_not_commit');
    assert.equal(refusedReview.error, 'executor_may_not_commit');
    assert.equal(calls.some(c => c.op === 'commit'), false, 'the implementer commits nothing');
    assert.equal(service.getCard('pub-exec').metadata.commitApproval.reviewedAt, 900, 'the stored approval is untouched');

    let orchestratorCommit = await service.commitCardForCard({ cardId: 'pub-exec' }, { principal: orchestrator });
    let orchestratorReview = await service.reviewCardCommitForCard(reviewInput, { principal: orchestrator });

    assert.equal(orchestratorCommit.ok, true);
    assert.notEqual(orchestratorReview.error, 'executor_may_not_commit');
  });

  for (let isolated of [true, false]) {
    it(`reaps the worktree of a rejected card on the next drive pass with isolation ${isolated ? 'on' : 'off'}`, async () => {
      autonomous();
      service.updateWorkflowBoard({ patch: { automation: { worktreeIsolation: isolated } }, reason: 'test' });
      let card = createCard('rej-1', 'in-progress');
      let metadata = {
        ...card.metadata,
        worktree: { path: '/wt/rej-1', branch: 'agent-portal/rej-1', baseRef: 'main', repoRoot: tmpDir, provisionedAt: 900 },
      };
      sg.commit([
        { op: 'set', path: `workflowCards/rej-1`, value: { ...card, columnId: 'rejected', lifecycle: 'idle', metadata } },
        { op: 'set', path: `workflowRuns/run-rej-1`, value: {
          schema: 'workflow-run/v1', id: 'run-rej-1', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'rej-1',
          status: 'completed', taskIds: ['task-rej-1'], startedAt: 900, updatedAt: 950, completedAt: 950,
        } },
      ], 'test:plant-rejected');

      await drive();

      assert.ok(calls.some(c => c.op === 'remove' && c.worktreePath === '/wt/rej-1'), 'the rejected worktree is removed');
      assert.equal(calls.find(c => c.op === 'remove' && c.worktreePath === '/wt/rej-1').branch, 'agent-portal/rej-1', 'the removal checks the card branch it would leave behind');
      assert.equal(service.getCard('rej-1').metadata?.worktree, undefined, 'the worktree pointer is cleared');
    });
  }

  it('reaps orphans in every repo cards use, counting live cards of every board, own worktrees only', async () => {
    let reaps = [];
    stub.reapOrphanWorktrees = async (args) => {
      reaps.push(args);
      return [];
    };
    autonomous();
    let projectRepo = path.join(tmpDir, 'proj-z');
    sg.commit([
      { op: 'set', path: 'projects/proj-z', value: { name: 'Proj Z', path: projectRepo } },
    ], 'test:register-project');
    let other = createCard('other-board-card', 'in-progress');
    sg.commit([
      { op: 'set', path: 'workflowCards/other-board-card', value: { ...other, boardId: 'other-board' } },
    ], 'test:move-to-other-board');

    await drive();

    let projectRootReap = reaps.find(args => args.repoRoot === tmpDir);
    let projectRepoReap = reaps.find(args => args.repoRoot === projectRepo);
    assert.ok(projectRootReap, 'the project root is reaped');
    assert.ok(projectRepoReap, 'the registered project repo is reaped too');
    assert.equal(projectRootReap.reapUnmarked, false);
    assert.equal(projectRepoReap.reapUnmarked, false, 'outside the project root only marked worktrees are reaped');
    assert.equal(projectRepoReap.owner, projectRootReap.owner);
    assert.ok(projectRootReap.owner, 'the reaper knows this installation');
    assert.ok(projectRootReap.isLive('other-board-card'), 'a live card of another board keeps its worktree');
  });

  it('lets two same-file cards run in parallel under isolation (no file-scope block)', async () => {
    autonomous(2);
    // Card A is already running in its own worktree on src/shared.js.
    let a = createCard('par-a', 'in-progress', { files: ['src/shared.js'] });
    let aMeta = {
      ...a.metadata,
      worktree: { path: '/wt/par-a', branch: 'agent-portal/par-a', baseRef: 'main', repoRoot: tmpDir, provisionedAt: 900 },
    };
    sg.commit([
      { op: 'set', path: `workflowCards/par-a`, value: { ...a, columnId: 'in-progress', lifecycle: 'running', metadata: aMeta } },
      { op: 'set', path: `workflowRuns/run-par-a`, value: {
        schema: 'workflow-run/v1', id: 'run-par-a', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'par-a',
        status: 'running', taskIds: ['task-par-a'], startedAt: 900, updatedAt: 950,
      } },
    ], 'test:plant-running-a');

    // Card B wants the SAME file. Under isolation it must start anyway — no shared-tree clobber.
    createCard('par-b', 'in-progress', { files: ['src/shared.js'] });
    let res = await service.orchestrateWorkItem({ cardId: 'par-b' });
    assert.equal(res.ok, true, 'card B starts despite overlapping files with running card A');
    assert.ok(calls.some(c => c.op === 'provision' && c.cardId === 'par-b'), 'card B gets its own worktree');
  });

  it('STILL blocks two same-file cards when isolation is disabled (shared tree)', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { worktreeIsolation: false, globalParallelLimit: 2 } }, { gatedBy: 'board.control' });
    let a = createCard('shr-a', 'in-progress', { files: ['src/shared.js'] });
    sg.commit([
      { op: 'set', path: `workflowCards/shr-a`, value: { ...a, columnId: 'in-progress', lifecycle: 'running' } },
      { op: 'set', path: `workflowRuns/run-shr-a`, value: {
        schema: 'workflow-run/v1', id: 'run-shr-a', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'shr-a',
        status: 'running', taskIds: ['task-shr-a'], startedAt: 900, updatedAt: 950,
      } },
    ], 'test:plant-running-shr-a');

    createCard('shr-b', 'in-progress', { files: ['src/shared.js'] });
    await assert.rejects(
      () => service.orchestrateWorkItem({ cardId: 'shr-b' }),
      /file scope/i,
      'without isolation, the shared-tree file-scope block still serializes same-file cards',
    );
  });

  it('blocks a same-file card whose provision already failed (known degraded — shared tree)', async () => {
    autonomous(2);
    let a = createCard('deg-a', 'in-progress', { files: ['src/shared.js'] });
    let b = createCard('deg-b', 'in-progress', { files: ['src/shared.js'] });
    sg.commit([
      { op: 'set', path: `workflowCards/deg-a`, value: { ...a, columnId: 'in-progress', lifecycle: 'running' } },
      { op: 'set', path: `workflowRuns/run-deg-a`, value: {
        schema: 'workflow-run/v1', id: 'run-deg-a', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'deg-a',
        status: 'running', taskIds: ['task-deg-a'], startedAt: 900, updatedAt: 950,
      } },
      // Card B's provision failed earlier: it is KNOWN to run in the shared tree, so "will isolate"
      // must not skip the blocker for it.
      { op: 'set', path: `workflowCards/deg-b`, value: {
        ...b, metadata: { ...b.metadata, worktreeError: { reason: 'git worktree add failed', at: 900 } },
      } },
    ], 'test:plant-degraded');

    await assert.rejects(
      () => service.orchestrateWorkItem({ cardId: 'deg-b' }),
      /file scope/i,
      'a degraded-isolation card serializes on file overlap with a running shared-tree peer',
    );
  });

  it('blocks a same-file card in a non-git repo even with isolation enabled (cannot isolate)', async () => {
    stub.isGitRepo = async () => false;
    autonomous(2);
    let a = createCard('ngit-a', 'in-progress', { files: ['src/shared.js'] });
    sg.commit([
      { op: 'set', path: `workflowCards/ngit-a`, value: { ...a, columnId: 'in-progress', lifecycle: 'running' } },
      { op: 'set', path: `workflowRuns/run-ngit-a`, value: {
        schema: 'workflow-run/v1', id: 'run-ngit-a', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'ngit-a',
        status: 'running', taskIds: ['task-ngit-a'], startedAt: 900, updatedAt: 950,
      } },
    ], 'test:plant-running-ngit-a');

    createCard('ngit-b', 'in-progress', { files: ['src/shared.js'] });
    await assert.rejects(
      () => service.orchestrateWorkItem({ cardId: 'ngit-b' }),
      /file scope/i,
      'a non-git project can never isolate, so same-file cards serialize',
    );
  });

  // Operational metadata (worktree pointer, escalation, dependency block…) is service-owned: it is
  // written only by the worktree/escalation/dependency paths. A caller's card write must neither wipe
  // it (a dropped worktree pointer makes the publish tail skip commit/merge, then the reaper deletes
  // uncommitted work).
  describe('service-owned worktree metadata survives caller writes', () => {
    it('a metadata patch does not wipe the worktree pointer', () => {
      plantPublishCard('card-keep', { worktree: true });
      let updated = service.createOrUpdateCard({
        cardId: 'card-keep', metadata: { note: 'caller annotation' },
      }).card;
      assert.equal(updated.metadata.note, 'caller annotation', 'caller metadata still lands');
      assert.equal(updated.metadata.worktree?.branch, 'agent-portal/card-keep', 'worktree pointer survives');
    });

    it('a caller cannot set the worktree pointer through metadata input', () => {
      createCard('card-forge', 'backlog');
      let forged = service.createOrUpdateCard({
        cardId: 'card-forge',
        metadata: { worktree: { path: '/evil', branch: 'x', baseRef: 'main' } },
      }).card;
      assert.equal(forged.metadata.worktree, undefined, 'worktree pointer cannot be forged by a card write');

      // And on CREATE a non-daemon caller cannot seed it either.
      let seeded = service.createOrUpdateCard({
        id: 'card-seeded', title: 'Seeded', columnId: 'backlog', actor: 'test',
        metadata: { worktree: { path: '/evil', branch: 'x', baseRef: 'main' } },
      }).card;
      assert.equal(seeded.metadata.worktree, undefined, 'worktree pointer cannot be seeded by a caller');
    });
  });

  // The per-project working directory is captured onto the card at intake (createWorkItem →
  // createOrUpdateCard → normalizeWorkflowCardInput) so a card carrying a `cwd` reaches its own repo.
  describe('cwd capture at intake', () => {
    it('persists args.cwd onto the card through createWorkItem', async () => {
      // Park the board out of autonomous mode so create just persists (no auto-orchestrate dispatch).
      service.updateWorkflowBoard({ mode: 'armed' }, { gatedBy: 'board.control' });
      let extRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-intake-'));
      let result = await service.createWorkItem({
        title: 'External card', columnId: 'backlog', cwd: extRepo, actor: 'test',
      }, { gatedBy: 'card.write' });
      assert.equal(result.ok, true);
      assert.equal(result.card.cwd, extRepo, 'cwd survives createWorkItem onto card.cwd');
      assert.equal(service.getCard(result.card.id).cwd, extRepo, 'and is persisted in the graph');
      fs.rmSync(extRepo, { recursive: true, force: true });
    });

    it('accepts the working_directory / workingDirectory aliases', () => {
      let snake = service.createOrUpdateCard({ id: 'cwd-snake', title: 'A', columnId: 'backlog', working_directory: '/repo/a' }).card;
      assert.equal(snake.cwd, '/repo/a');
      let camel = service.createOrUpdateCard({ id: 'cwd-camel', title: 'B', columnId: 'backlog', workingDirectory: '/repo/b' }).card;
      assert.equal(camel.cwd, '/repo/b');
    });
  });

  // The base repo a card's worktree is cut from, and where its run executes, follow a fixed precedence:
  //   metadata.worktree.repoRoot > card.cwd > resolveRepoForProject(projectId) > projectRoot.
  // These cover each rung. A card with no cwd and no project-path registration must fall back to
  // projectRoot byte-for-byte (the single-repo default).
  describe('cardBaseRepo / cardWorkingDir repo precedence', () => {
    function lastProvision() {
      return calls.filter(c => c.op === 'provision').at(-1) ?? null;
    }

    it('uses the board projectRoot when a card carries neither cwd nor a registered project path', async () => {
      autonomous();
      createCard('base-default', 'in-progress', { files: ['src/x.js'] });

      await service.orchestrateWorkItem({ cardId: 'base-default', force: true });

      assert.equal(lastProvision().repoRoot, tmpDir, 'no cwd / no project path → the board project root');
      assert.equal(lastDelegateCwd(), '/wt/base-default', 'the run executes in the worktree cut from that root');
    });

    it('cuts the worktree from the card cwd when set (an external project repo)', async () => {
      autonomous();
      let extRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-ext-'));
      createCard('base-cwd', 'in-progress', { files: ['src/x.js'], cwd: extRepo });

      await service.orchestrateWorkItem({ cardId: 'base-cwd', force: true });

      assert.equal(lastProvision().repoRoot, extRepo, 'card.cwd is the base repo');
      fs.rmSync(extRepo, { recursive: true, force: true });
    });

    it('resolves the base repo from the registered project path when only projectId travels', async () => {
      autonomous();
      let projRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-proj-'));
      sg.commit([{ op: 'set', path: 'projects/proj-x', value: { name: 'Proj X', path: projRepo } }], 'test:register-project');
      createCard('base-proj', 'in-progress', { files: ['src/x.js'], projectId: 'proj-x' });

      await service.orchestrateWorkItem({ cardId: 'base-proj', force: true });

      assert.equal(lastProvision().repoRoot, projRepo, 'projectId → projects/<id>.path is the base repo');
      fs.rmSync(projRepo, { recursive: true, force: true });
    });

    it('prefers card cwd over the registered project path', async () => {
      autonomous();
      let projRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-proj-'));
      let cwdRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-cwd-'));
      sg.commit([{ op: 'set', path: 'projects/proj-y', value: { name: 'Proj Y', path: projRepo } }], 'test:register-project');
      createCard('base-cwd-wins', 'in-progress', { files: ['src/x.js'], projectId: 'proj-y', cwd: cwdRepo });

      await service.orchestrateWorkItem({ cardId: 'base-cwd-wins', force: true });

      assert.equal(lastProvision().repoRoot, cwdRepo, 'explicit cwd outranks the project-path fallback');
      fs.rmSync(projRepo, { recursive: true, force: true });
      fs.rmSync(cwdRepo, { recursive: true, force: true });
    });

    it('falls back to projectRoot when the card projectId has no registered path (resolveRepoForProject → null)', async () => {
      autonomous();
      createCard('base-unknown-proj', 'in-progress', { files: ['src/x.js'], projectId: 'never-registered' });

      await service.orchestrateWorkItem({ cardId: 'base-unknown-proj', force: true });

      assert.equal(lastProvision().repoRoot, tmpDir, 'an unknown projectId leaves the projectRoot default unchanged');
    });
  });
});
