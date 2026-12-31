import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import './support/direct-git.js';
import './support/skip-disk-barrier.js';
import {
  coalesceReturnEvents, DEFAULT_WORKFLOW_BOARD_ID, deriveWorkflowWaiting, normalizeWorkflowReturnEvent,
} from '../../src/iso/workflow-board.js';
import { auditRefusal, commitAuditOf, reviewedCommitMessage } from '../../src/node/workflow-commit-gate.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { workingContentRevision, workingRevision } from '../../src/node/project-graph/technical-context.js';
import { NO_CONTENT_REVISION } from '../../src/node/project-graph/content-revision.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { auditEvidence } from '../../src/node/owner-controls/audit-evidence.js';
import { createAuditRunner } from '../../src/node/owner-controls/audit-runner.js';
import { agentPrincipal, daemonPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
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
  let delegate;
  let prompts;
  let wakes;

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

  async function recordApprovedCommits(id, commits) {
    let card = service.getCard(id);
    for (let entry of commits) {
      gitIn(card.metadata.worktree.path, ['commit', '-q', '--allow-empty', '-m', 'test: reviewed commit']);
      entry.sha = headOf(card.metadata.worktree.path);
    }
    let approval = {
      baseSha: card.metadata.worktree.baseSha,
      stagedTree: 'reviewed-tree',
      paths: ['change.js'],
      reviewedAt: now++,
      artifactRevision: await contentRevisionOf(id),
      committedSha: commits.at(-1).sha,
    };
    let basis = JSON.stringify([approval.baseSha, approval.stagedTree, approval.paths, approval.reviewedAt]);
    let approvalId = createHash('sha256').update(basis).digest('hex').slice(0, 16);
    commits.at(-1).approvalId = approvalId;
    let metadata = {
      ...card.metadata, commitApproval: approval, commitManifest: approval.paths, publication: { commits },
    };
    sg.commit([{ op: 'set', path: 'workflowCards/' + id, value: { ...card, metadata } }], 'test:approved');
  }

  function createService({ realGit = false, ahead = 1, reuseWorktree = false } = {}) {
    reviewCalls = [];
    prompts = [];
    wakes = null;
    delegate = null;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async (_server, _method, payload) => {
          if (payload?.name === 'wake_task' && wakes) {
            wakes.push(payload.arguments.message);
            let receipt = { ok: true, requested: true, delivered: true, taskId: payload.arguments.task_id };
            return { content: [{ type: 'text', text: JSON.stringify(receipt) }] };
          }
          if (['finish_task', 'cancel_task'].includes(payload?.name)) {
            return {
              content: [{ type: 'text', text: 'stopped' }],
              structuredContent: { stop: { ended: true, reason: null, processes: [] } },
            };
          }
          if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
          // Once an orchestrator stopped, MAIN reads why. These tests count the turns of the orchestrator.
          if (!payload.arguments.prompt.includes('You are MAIN.')) prompts.push(payload.arguments.prompt);
          return { content: [{ type: 'text', text: 'ok' }], taskId: delegate?.() };
        },
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      worktreeOps: realGit ? undefined : {
        isGitRepo: async () => true,
        provisionWorktree: async ({ cardId, heldBaseSha }) => (reuseWorktree ? {
          ok: true,
          path: path.join(tmpDir, 'worktrees', cardId),
          branch: `agent-portal/${cardId}`,
          baseRef: 'main',
          baseSha: heldBaseSha,
        } : { ok: false }),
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
  async function plantAuditedCard(id, {
    worktree = true, runFinalText = null, signed = true, executedByAgents = ['backend-engineer'],
  } = {}) {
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
    if (worktree) {
      initRepo(wtPath);
      gitIn(wtPath, ['checkout', '-q', '-b', `agent-portal/${id}`]);
    }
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
    if (signed) plantBoardPass(id, worktree ? await contentRevisionOf(id) : null);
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

  function runsOf(id) {
    return Object.values(sg.get('workflowRuns') ?? {}).filter(run => run.cardId === id);
  }

  async function turnsOfDrive(id) {
    let before = runsOf(id).length;
    await drive();
    return runsOf(id).length - before;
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

  it('delivers only a clean published pin in the assigned checkout', async t => {
    let dir = path.join(tmpDir, 'project');
    initRepo(dir);
    let git = (...args) => gitIn(dir, args);
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    sg.commit([{ op: 'set', path: 'projects/agent-portal', value: { id: 'agent-portal', path: dir } }], 'test:project');
    createService({ realGit: true });
    let id = 'library';
    await plantAuditedCard(id, { worktree: false, signed: false });
    let remote = path.join(tmpDir, 'remote.git');
    let url = 'https://example.invalid/lib.git';
    let config = path.join(tmpDir, 'git-config');
    let previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    t.after(() => {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    });
    git('config', '--global', 'url.' + remote + '.insteadOf', url);
    git('init', '--bare', remote);
    git('checkout', '-b', 'fix/library');
    let library = path.join(dir, 'lib');
    initRepo(library);
    git('config', '-f', '.gitmodules', 'submodule.lib.path', 'lib');
    git('config', '-f', '.gitmodules', 'submodule.lib.url', url);
    git('-c', 'advice.addEmbeddedRepo=false', 'add', '.gitmodules', 'lib');
    git('commit', '-qm', 'add library');
    let files = ['lib'];
    sg.commit([{ op: 'set', path: `workflowCards/${id}/entityRefs/files`, value: files }], 'test:scope');
    fs.writeFileSync(path.join(dir, 'outside.txt'), 'owner');
    fs.writeFileSync(path.join(library, 'x.js'), 'export default 1;');
    gitIn(library, ['add', 'x.js']);
    gitIn(library, ['commit', '-qm', 'advance']);
    let pin = headOf(library);
    plantBoardPass(id, (await workingRevision(dir)).key);
    await drive();
    let modules = path.join(dir, '.gitmodules');
    let original = fs.readFileSync(modules);
    sg.commit([{ op: 'set', path: `workflowCards/${id}/entityRefs/files`, value: [...files, '.gitmodules'] }], 'test:scope');
    git('config', '-f', '.gitmodules', 'submodule.lib.url', 'https://example.invalid/other.git');
    plantBoardPass(id, (await workingRevision(dir)).key);
    let changed = await reviewWith(id, [...files, '.gitmodules']);
    assert.match(changed.reason, /unchanged \.gitmodules/, JSON.stringify(changed));
    fs.writeFileSync(modules, original);
    plantBoardPass(id, (await workingRevision(dir)).key);
    let refused = await reviewWith(id, files);
    assert.match(refused.reason, /published/, JSON.stringify(refused));
    gitIn(library, ['push', '-q', remote, 'HEAD:refs/heads/dev']);
    fs.writeFileSync(path.join(library, 'unrelated.txt'), 'pending edit');
    let dirty = await reviewWith(id, files);
    assert.notEqual(dirty.committable, true);
    fs.unlinkSync(path.join(library, 'unrelated.txt'));
    let review = await reviewWith(id, files);
    assert.equal(review.committable, true, JSON.stringify(review));
    assert.equal(review.pinMoves[0].to, pin);
    let before = headOf(dir);
    gitIn(remote, ['update-ref', '-d', 'refs/heads/dev', pin]);
    let stale = await service.commitCardForCard({ cardId: id });
    assert.equal(stale.ok, false, JSON.stringify(stale));
    assert.equal(headOf(dir), before);
    gitIn(library, ['push', '-q', remote, 'HEAD:refs/heads/dev']);
    let result = await service.commitCardForCard({ cardId: id });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(git('rev-parse', 'HEAD:lib'), pin);
    assert.equal(git('status', '--porcelain'), '?? outside.txt');
    createService({ realGit: true });
    assert.match((await reviewWith(id, files)).reason, /already landed/);
  });

  it('keeps an unverified checkout visible to the orchestrator and rejects a forged assignment', async () => {
    let root = path.join(tmpDir, 'registered');
    let dir = path.join(tmpDir, 'foreign');
    initRepo(root);
    initRepo(dir);
    gitIn(dir, ['checkout', '-b', 'fix/foreign']);
    sg.commit([{ op: 'set', path: 'projects/agent-portal', value: { id: 'agent-portal', path: root } }], 'test:project');
    createService({ realGit: true });
    let cardId = 'foreign';
    await plantAuditedCard(cardId, { worktree: false, signed: false });
    let files = ['change.js'];
    fs.writeFileSync(path.join(dir, files[0]), 'export default 1;\n');
    let assignedCheckout = { path: dir, root, projectId: 'agent-portal', baseSha: headOf(dir), branch: 'fix/foreign' };
    await service.updateWorkItem({ cardId, patch: { cwd: dir, files, metadata: { assignedCheckout } } });
    assert.equal(service.getCard(cardId).metadata.assignedCheckout, undefined);
    plantBoardPass(cardId, (await workingRevision(dir)).key);
    await drive();
    assert.match(JSON.stringify(service.getCard(cardId).metadata.returns), /Changes could not be determined/);
    assert.match((await reviewWith(cardId, files)).reason, /registered project/);
    let close = await service.completeCard({ cardId, reason: 'No Git work' });
    assert.equal(close.error, 'checkout_unverified', JSON.stringify(close));
    assert.equal(service.getCard(cardId).metadata.commitDecision, undefined);
    assert.equal(headOf(dir), assignedCheckout.baseSha);
  });

  it('lets the live project orchestrator extend its assigned checkout scope once with a clean file', async () => {
    let root = path.join(fs.realpathSync(tmpDir), 'project');
    let dir = path.join(fs.realpathSync(tmpDir), 'linked');
    let testFile = 'test/unit/runtime-activation-view.test.js';
    let files = ['runtime-activation-view.js'];
    initRepo(root);
    fs.mkdirSync(path.dirname(path.join(root, testFile)), { recursive: true });
    for (let file of [...files, testFile, 'foreign.js', 'other.js']) {
      fs.writeFileSync(path.join(root, file), 'export default true;\n');
    }
    gitIn(root, ['add', '.']);
    gitIn(root, ['commit', '-q', '-m', 'test: prepare project files']);
    gitIn(root, ['worktree', 'add', '-q', '-b', 'feat/versions', dir]);
    sg.set('projects/agent-portal', { id: 'agent-portal', path: root }, 'test:project');
    createWorkingService({ realGit: true });
    service.updateWorkflowBoard({ mode: 'armed' });
    let cardId = 'versions';
    service.createOrUpdateCard({
      id: cardId, title: 'Show the active version', body: 'Verify the version after rollback.',
      projectId: 'agent-portal', columnId: 'ready', domain: 'backend', owner: 'orchestrator',
      acceptanceCriteria: ['The view displays the active revision.'],
    });
    await service.updateWorkItem({ cardId, patch: { cwd: dir, files } });
    let current = () => service.getCard(cardId);
    let link = current().metadata.assignedCheckout;
    assert.equal(link?.path, dir);
    let { run } = await service.orchestrateWorkItem({ cardId });
    let lease = sg.get(`workflowLeases/${cardId}`);
    assert.equal(lease.runId, run.id);
    assert.ok(lease.leaseExpiresAt > now);
    assert.equal(run.roleRouting.stage, 'orchestrate');
    assert.ok(run.projectOrchestrator && run.projectOrchestrator !== 'main');
    let context = { principal: agentPrincipal({ slug: 'orchestrator' }), verifiedTaskId: run.taskIds[0] };
    let claim = (file, caller = context) => service.claimFiles({ cardId, files: [file] }, caller);
    fs.writeFileSync(path.join(dir, 'foreign.js'), 'export default false;\n');
    let before = current();
    assert.equal((await claim(testFile, { ...context, verifiedTaskId: 'another-task' })).ok, false);
    assert.equal((await claim('foreign.js')).ok, false);
    gitIn(dir, ['checkout', '-q', '-b', 'fix/moved']);
    assert.equal((await claim(testFile)).ok, false);
    gitIn(dir, ['checkout', '-q', 'feat/versions']);
    assert.deepEqual(current(), before);

    let stale = await service.claimFiles({ cardId, files: [testFile], expectedVersion: before.version - 1 }, context);
    assert.equal(stale.ok, false);
    assert.match(stale.reason, /version changed/);
    assert.deepEqual(current(), before);
    let added = await claim(testFile);
    assert.equal(added.ok, true, JSON.stringify(added));
    let extended = current();
    assert.deepEqual(extended.files, [...files, testFile]);
    assert.deepEqual(extended.metadata.assignedCheckout, link);
    assert.ok(!extended.metadata.worktree);
    assert.equal((await claim(testFile)).ok, true);
    assert.equal(current().version, extended.version);
    assert.deepEqual(runsOf(cardId).map(item => item.id), [run.id]);
    assert.equal(prompts.length, 1);
    now = lease.leaseExpiresAt + 1;
    assert.equal((await claim('other.js')).ok, false);
    assert.deepEqual(current(), extended);
    assert.equal(fs.readFileSync(path.join(dir, 'foreign.js'), 'utf8'), 'export default false;\n');
  });

  it('rechecks the assigned branch at execution before sending the worker a prompt', async () => {
    let root = path.join(fs.realpathSync(tmpDir), 'project');
    let dir = path.join(fs.realpathSync(tmpDir), 'linked');
    initRepo(root);
    gitIn(root, ['worktree', 'add', '-q', '-b', 'feat/versions', dir]);
    sg.set('projects/agent-portal', { id: 'agent-portal', path: root }, 'test:project');
    createWorkingService({ realGit: true });
    service.updateWorkflowBoard({ mode: 'armed' });
    let cardId = 'checkout-handoff';
    service.createOrUpdateCard({
      id: cardId, title: 'Fix version display', body: 'Show the version after rollback.',
      projectId: 'agent-portal', columnId: 'in-progress', domain: 'backend', owner: 'orchestrator',
      acceptanceCriteria: ['The version is visible.'], assignedAgent: 'backend-engineer',
    });
    await service.updateWorkItem({ cardId, patch: { cwd: dir, files: ['version.js'] } });
    assert.equal(service.getCard(cardId).metadata.assignedCheckout?.path, dir);
    gitIn(dir, ['checkout', '-q', '-b', 'fix/moved']);
    let stopped = await service.orchestrateWorkItem({ cardId });
    assert.equal(stopped.run.status, 'failed');
    assert.match(stopped.sideEffects[0].error, /assigned checkout and active handoff/);
    assert.equal(prompts.length, 0);
    gitIn(dir, ['checkout', '-q', 'feat/versions']);
    let started = await service.orchestrateWorkItem({ cardId, force: true });
    assert.equal(started.run.status, 'running');
    assert.equal(started.run.workingDir, dir);
    assert.equal(prompts.length, 1);
  });

  for (let linked of [false, true]) {
    let checkout = linked ? 'linked' : 'registered';
    it(`delivers once in the ${checkout} checkout and preserves foreign staged and unstaged work`, () => deliverAssigned(linked));
  }

  async function deliverAssigned(linked) {
    let root = path.join(fs.realpathSync(tmpDir), 'project');
    initRepo(root);
    let dir = linked ? path.join(fs.realpathSync(tmpDir), 'linked') : root;
    if (linked) gitIn(root, ['worktree', 'add', '-b', 'fix/ordinary', dir]);
    let git = (...args) => gitIn(dir, args);
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    sg.commit([{ op: 'set', path: 'projects/agent-portal', value: { id: 'agent-portal', path: root } }], 'test:project');
    createService({ realGit: true });
    let id = 'ordinary';
    await plantAuditedCard(id, { worktree: false, signed: false });
    sg.commit([{ op: 'set', path: `workflowCards/${id}/entityRefs/files`, value: ['change.js', 'extra.js'] }], 'test:scope');
    fs.writeFileSync(path.join(dir, 'change.js'), 'export default 1;\n');
    fs.writeFileSync(path.join(dir, 'foreign.txt'), 'staged');
    git('add', 'foreign.txt');
    fs.writeFileSync(path.join(dir, 'foreign.txt'), 'unstaged');
    let files = ['change.js'];
    if (linked) {
      let patch = { cwd: dir };
      let before = service.getCard(id);
      let principal = agentPrincipal({ slug: 'orchestrator' });
      await service.updateWorkItem({ cardId: id, patch }, { principal });
      assert.equal(service.getCard(id).metadata.assignedCheckout, undefined);
      await service.updateWorkItem({ cardId: id, patch, expectedVersion: service.getCard(id).version });
      let link = service.getCard(id).metadata.assignedCheckout;
      assert.equal(link?.baseSha, headOf(root));
      assert.equal(link?.path, dir);
      assert.equal(link?.projectId, before.projectId);
      let edit = await service.updateWorkItem({ cardId: id, patch: { cwd: root } }, { principal });
      assert.equal(edit.ok, false);
      assert.equal(service.createOrUpdateCard({ id, projectId: 'other', cwd: root }, principal).ok, false);
      assert.equal(service.getCard(id).cwd, dir);
      assert.deepEqual(service.getCard(id).metadata.assignedCheckout, link);
      git('checkout', '-b', 'fix/moved');
      assert.match((await reviewWith(id, files)).reason, /changed since assignment/);
      git('checkout', 'fix/ordinary');
    } else {
      assert.match((await reviewWith(id, files)).reason, /development branch/);
      git('checkout', '-b', 'fix/ordinary');
    }
    assert.match((await reviewWith(id, ['foreign.txt'])).reason, /declared/);
    git('add', 'change.js');
    assert.match((await reviewWith(id, files)).reason, /already staged/);
    git('reset', 'HEAD', '--', 'change.js');
    fs.writeFileSync(path.join(dir, 'extra.js'), 'export default 2;\n');
    assert.match((await reviewWith(id, files)).reason, /all changed files/);
    fs.unlinkSync(path.join(dir, 'extra.js'));
    plantBoardPass(id, (await workingRevision(dir)).key);
    await drive();
    assert.equal(service.getCard(id).metadata.commitDecisionPending.runId, 'run-ordinary');
    assert.match(JSON.stringify(service.getCard(id).metadata.returns), /commit_review/);
    let invoke = async (action, args = {}) => {
      let response = await handleWorkflowBoardTool(null, 'workflow_board', { action, cardId: id, ...args }, 'mcp',
        { workflowService: service, stateGraph: sg, context: { verifiedSlug: 'orchestrator' } });
      let payload = JSON.parse(response.content[0].text);
      return payload.result ?? payload;
    };
    let early = await invoke('complete_card', { reason: 'No prior commit' });
    assert.equal(early.error, 'decision_required', JSON.stringify(early));
    let review = await invoke('commit_review', {
      commitReview: { paths: files, message: { subject: 'feat(backend): add the change' } },
    });
    assert.equal(review.committable, true, JSON.stringify(review));
    assert.equal((await reviewWith(id, files)).idempotent, true);
    git('checkout', '-b', 'fix/other');
    assert.equal((await service.commitCardForCard({ cardId: id })).ok, false);
    git('checkout', 'fix/ordinary');
    let mergeHead = path.join(git('rev-parse', '--absolute-git-dir'), 'MERGE_HEAD');
    fs.writeFileSync(mergeHead, headOf(dir) + '\n');
    assert.match((await service.commitCardForCard({ cardId: id })).reason, /merge is in progress/);
    assert.equal(git('rev-list', '--count', 'HEAD'), '1');
    fs.unlinkSync(mergeHead);
    let reviewed = structuredClone(service.getCard(id));
    let result = await invoke('commit_card');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(git('ls-tree', '--name-only', 'HEAD'), 'change.js');
    assert.equal(git('show', ':foreign.txt'), 'staged');
    assert.equal(fs.readFileSync(path.join(dir, 'foreign.txt'), 'utf8'), 'unstaged');
    assert.equal(git('diff', '--cached', '--name-only'), 'foreign.txt');
    createService({ realGit: true });
    let retry = await invoke('commit_card');
    assert.equal(retry.error, 'decision_required', JSON.stringify(retry));
    assert.match(retry.reason, /verify any required delivery evidence/);
    assert.match((await reviewWith(id, files)).reason, /already landed/);
    // Recreate a process death between the branch update and the index and publication receipts.
    git('reset', 'HEAD^', '--', 'change.js');
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: reviewed }], 'test:lost-receipt');
    createService({ realGit: true });
    assert.match((await reviewWith(id, files)).reason, /already landed/);
    let finished = await invoke('complete_card', { reason: 'Reviewed change delivered' });
    assert.equal(finished.commitDecision?.decision, 'committed', JSON.stringify(finished));
    assert.equal(git('diff', '--cached', '--name-only'), 'foreign.txt');
    assert.equal(git('show', ':foreign.txt'), 'staged');
    assert.equal(service.getCard(id).metadata.publication.commits.length, 1);
    assert.equal(git('rev-list', '--count', 'HEAD'), '2');
    assert.ok(!service.getCard(id).metadata.worktree);
    if (linked) assert.equal(headOf(root), git('rev-parse', 'HEAD^'));
  }

  it('does not reopen a delivery decision from an earlier PASS while a fresh audit awaits admission', async () => {
    createService();
    await plantAuditedCard('fresh');
    let card = service.getCard('fresh');
    sg.merge('workflowCards/fresh', {
      metadata: { ...card.metadata, auditRequestedAt: now },
    }, 'test');
    await drive();
    assert.equal(service.getCard('fresh').metadata.commitDecisionPending, undefined);
  });

  it('holds a code card with changes after its audit PASS for the orchestrator, which owns the named wait', async () => {
    createService();
    await plantAuditedCard('code');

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
    await plantAuditedCard('explicit');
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
    let retry = await service.completeCard(args);
    assert.equal(retry.idempotent, true, JSON.stringify(retry));
    assert.equal(service.getCard('explicit').version, card.version);

    assert.ok(Object.hasOwn(card.metadata, 'releasedArtifactRevision'), 'its worktree is released');
    let endAudit = startAnotherAudit('explicit');
    assert.equal((await service.completeCard(args)).error, 'audit_required');
    endAudit();
    assert.equal((await service.completeCard(args)).idempotent, true);
  });

  /** A second audit of the card that still runs. */
  function startAnotherAudit(cardId) {
    let run = { id: 'run-other-audit', cardId, status: 'running', startedAt: now, updatedAt: now, taskIds: [], roleRouting: { stage: 'audit' } };
    sg.commit([{ op: 'set', path: `workflowRuns/${run.id}`, value: run }], 'test:audit');
    return () => sg.commit([{ op: 'delete', path: `workflowRuns/${run.id}` }], 'test:audit');
  }

  it('rejects a stale PASS, untrusted commit evidence and another agent making a decision', async () => {
    createService();
    let dir = await plantAuditedCard('drift');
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
      await plantAuditedCard(id);
      plantBoardPass(id, await contentRevisionOf(id));
      await drive();
      let runCount = service.getRunsForCard(id).length;
      let commits = Array.from({ length: count }, (_, i) => ({
        sha: String(i + 1).repeat(40), at: now++, approvalId: 'approval-' + i,
      }));
      await recordApprovedCommits(id, commits);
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
    await plantAuditedCard('no-code');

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
    await plantAuditedCard('declined');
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
    await plantAuditedCard('undecided');
    await drive();

    assert.equal((await service.commitCardForCard({ cardId: 'undecided', decision: 'no_commit' }, {})).error, 'reason_required');
    assert.equal((await service.commitCardForCard({ cardId: 'undecided', decision: 'finish' }, {})).error, 'no_commits_recorded');
    assert.equal(service.getCard('undecided').columnId, 'quality-audit');
  });

  it('accepts the board PASS of a reviewer other than the implementer on the same revision', async () => {
    createService();
    await plantAuditedCard('board-pass');
    let revision = await contentRevisionOf('board-pass');
    plantBoardPass('board-pass', revision);

    let result = await reviewWith('board-pass');

    assert.equal(result.ok, true, result.reason);
    assert.equal(reviewCalls.at(-1).audit.status, 'approved');
    assert.equal(reviewCalls.at(-1).revision, revision);
  });

  it('refuses the board PASS after the worktree changed since it passed', async () => {
    createService();
    let wtPath = await plantAuditedCard('changed');
    let revision = await contentRevisionOf('changed');
    plantBoardPass('changed', revision);
    fs.writeFileSync(path.join(wtPath, 'late.txt'), 'changed after the audit\n');

    let result = await reviewWith('changed');

    assert.equal(result.ok, false);
    assert.match(result.reason, /the artifacts changed after the audit/);
  });

  it('never accepts a board PASS signed by an implementer or by the daemon', () => {
    let card = { metadata: { executedByAgents: ['backend-engineer'] } };
    assert.equal(commitAuditOf(card, { audit: { status: 'passed', signedBy: 'backend-engineer', artifactRevision: 'r' } }, []), null);
    assert.equal(commitAuditOf(card, { audit: { status: 'passed', signedBy: 'daemon', artifactRevision: 'r' } }, []), null);
    assert.equal(commitAuditOf(card, { audit: {
      status: 'passed', signedBy: 'daemon', artifactRevision: 'r',
      boardAuditRun: true, runId: 'audit-run', waiver: { approver: 'owner' },
    } }, []), null);
    assert.equal(commitAuditOf(card, { audit: { status: 'failed', signedBy: 'code-reviewer', artifactRevision: 'r' } }, []).status, 'failed');
    assert.deepEqual(
      commitAuditOf(card, { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r', at: 5 } }, []),
      { status: 'approved', artifactRevision: 'r', commit: null, signedBy: 'code-reviewer', source: 'board', at: 5 },
    );
  });

  it('keeps the owner independent audit as the audit the gate reads', () => {
    let owner = { status: 'approved', artifactRevision: 'owner-rev' };
    let card = { metadata: { independentAudit: owner } };
    assert.equal(commitAuditOf(card, { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r' } }, []), owner);
  });

  it('records an explicit COMPLETION_PROOF: FAIL of the audit run as a failed audit check', async () => {
    createService();
    await plantAuditedCard('failed-audit', {
      runFinalText: 'The criterion is not met.\n\nCOMPLETION_PROOF: FAIL the criterion is not met',
      signed: false,
    });
    sg.merge('workflowRuns/run-failed-audit', { auditRevision: { artifactRevision: 'reviewed-revision' } });

    await drive();

    assert.equal(checksOf('failed-audit').audit.status, 'failed');
    assert.equal(checksOf('failed-audit').audit.runId, 'run-failed-audit');
    assert.equal(checksOf('failed-audit').audit.artifactRevision, 'reviewed-revision');
    assert.equal(service.getCard('failed-audit').columnId, 'quality-audit');
    let recordedAt = checksOf('failed-audit').audit.at;

    await drive();

    assert.equal(checksOf('failed-audit').audit.at, recordedAt, 'a repeated tick keeps the recorded failed audit');
  });

  it('a finish decision closes the card after its commit landed', async () => {
    createService();
    await plantAuditedCard('committed');
    await drive();
    let pending = service.getCard('committed').metadata.commitDecisionPending;
    let commits = [
      { sha: 'abcdef1234567', at: pending.at + 1, paths: [] },
    ];
    await recordApprovedCommits('committed', commits);

    let decision = await service.commitCardForCard({ cardId: 'committed', decision: 'finish' }, {});
    assert.equal(decision.ok, true);
    await drive();

    let card = service.getCard('committed');
    assert.equal(card.columnId, 'done');
    assert.deepEqual(card.metadata.commitDecision.commits, commits.map(entry => entry.sha));
  });

  it('completes after a consumed commit decision without another Git write or run', async () => {
    createService();
    let dir = await plantAuditedCard('interrupted');
    plantBoardPass('interrupted', await contentRevisionOf('interrupted'));
    await drive();
    let pending = service.getCard('interrupted').metadata.commitDecisionPending;
    await recordApprovedCommits('interrupted', [{ sha: 'abcdef1234567', at: pending.at + 1 }]);
    let head = headOf(dir);
    let runs = service.getRunsForCard('interrupted').length;
    let finish = await service.commitCardForCard({ cardId: 'interrupted', decision: 'finish' });
    assert.equal(finish.ok, true);
    let card = service.getCard('interrupted');
    assert.equal(card.metadata.commitDecisionPending, undefined);
    assert.equal((await service.commitCardForCard({ cardId: card.id })).error, 'already_decided');
    let args = { cardId: card.id, reason: 'Complete reviewed work' };
    assert.equal((await service.completeCard(args)).idempotent, true);
    assert.equal((await service.completeCard(args)).idempotent, true);
    await drive();
    assert.equal(service.getCard(card.id).columnId, 'done');
    assert.equal(headOf(dir), head);
    assert.equal(service.getRunsForCard(card.id).length, runs);
  });

  it('recovers an approved commit landed before its record without committing again', async () => {
    createService();
    let dir = await plantAuditedCard('lost-record');
    fs.writeFileSync(path.join(dir, 'change.js'), 'export default 1;\n');
    let revision = await contentRevisionOf('lost-record');
    plantBoardPass('lost-record', revision);
    await drive();
    let card = service.getCard('lost-record');
    gitIn(dir, ['add', '--', 'change.js']);
    let tree = gitIn(dir, ['write-tree']);
    let approval = {
      baseSha: headOf(dir), stagedTree: tree, paths: ['change.js'], reviewedAt: now++,
      targetBranch: 'main', artifactRevision: revision,
      message: { subject: 'feat: add reviewed change' },
      checks: { stagedStat: { ok: true }, artifacts: { ok: true } },
    };
    sg.commit([{ op: 'set', path: 'workflowCards/lost-record', value: {
      ...card, metadata: {
        ...card.metadata,
        commitApproval: approval, commitManifest: approval.paths,
      },
    } }], 'test:approval');
    gitIn(dir, ['commit', '-q', '-m', reviewedCommitMessage(approval, card.id)]);
    let sha = headOf(dir);
    let args = { cardId: card.id, reason: 'Recover reviewed commit' };
    let noCommit = await service.commitCardForCard({ ...args, decision: 'no_commit' });
    assert.equal(noCommit.error, 'decision_required');
    assert.equal(service.getCard(card.id).metadata.commitDecision, undefined);
    let approvedCard = service.getCard(card.id);
    sg.commit([{ op: 'set', path: 'workflowCards/lost-record', value: {
      ...approvedCard, metadata: { ...approvedCard.metadata, commitManifest: ['other.js'] },
    } }], 'test:invalid-manifest');
    assert.equal((await service.completeCard(args)).error, 'approval_stale');
    sg.commit([{ op: 'set', path: 'workflowCards/lost-record', value: approvedCard }], 'test:restore');
    let endAudit = startAnotherAudit(card.id);
    let audited = await service.commitCardForCard({ cardId: card.id });
    assert.deepEqual([audited.error, audited.reason], ['approval_stale', 'the landed commit no longer matches the reviewed approval']);
    endAudit();
    let result = await service.completeCard(args);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.commitDecision.commits, [sha]);
    assert.equal((await service.completeCard(args)).idempotent, true);
    await drive();
    assert.equal(service.getCard(card.id).columnId, 'done');
    assert.equal(headOf(dir), sha);
    assert.equal(service.getCard(card.id).metadata.publication.commits.length, 1);
  });

  // Reproduces the card whose own reviewed commit landed and was merged into the target: the commit was recorded
  // under its approval, a later audit PASS on the empty revision opened a new decision after it, and the base
  // of the card worktree advanced to the merge.
  const LANDED_REFUSAL_ERRORS = {
    'changed scope': 'approval_stale',
    'changed manifest': 'approval_stale',
    'unmatched commit': 'approval_stale',
    'approval without a passed revision': 'approval_stale',
    'dirty file': 'audit_required',
    'further unmerged commit': 'approval_stale',
    'revert on the card branch': 'audit_required',
    'no audit on the current revision': 'audit_required',
    'an audit hold': 'audit_required',
  };

  async function landedAndMerged(id) {
    let dir = await plantAuditedCard(id);
    fs.writeFileSync(path.join(dir, 'change.js'), 'export default 1;\n');
    let revision = await contentRevisionOf(id);
    plantBoardPass(id, revision);
    await drive();
    let pending = service.getCard(id).metadata.commitDecisionPending;
    gitIn(dir, ['add', '--', 'change.js']);
    let approval = {
      baseSha: service.getCard(id).metadata.worktree.baseSha,
      stagedTree: gitIn(dir, ['write-tree']),
      paths: ['change.js'],
      reviewedAt: now++,
      targetBranch: 'main',
      artifactRevision: revision,
      message: { subject: 'feat: add reviewed change' },
      checks: { stagedStat: { ok: true }, artifacts: { ok: true } },
    };
    gitIn(dir, ['commit', '-q', '-m', reviewedCommitMessage(approval, id)]);
    let sha = headOf(dir);
    let approvalId = createHash('sha256')
      .update(JSON.stringify([approval.baseSha, approval.stagedTree, approval.paths, approval.reviewedAt]))
      .digest('hex').slice(0, 16);
    let card = service.getCard(id);
    let run = sg.get(`workflowRuns/run-${id}`);
    let scope = scopeRevision({ ...card, metadata: { ...card.metadata, commitManifest: approval.paths } });
    let commitAt = now++;
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          metadata: {
            ...card.metadata,
            commitApproval: { ...approval, committedSha: sha },
            commitManifest: approval.paths,
            publication: {
              branch: `agent-portal/${id}`,
              baseRef: 'main',
              commits: [{ sha, approvalId, at: commitAt, paths: approval.paths, base: 'main' }],
            },
          },
        },
      },
      {
        op: 'set',
        path: `workflowRuns/run-${id}`,
        value: {
          ...run,
          roleRouting: { stage: 'audit' },
          auditRevision: { artifactRevision: revision, scopeRevision: scope, passedAt: approval.reviewedAt - 1 },
        },
      },
    ], 'test:landed-approval');
    let merged = gitIn(dir, ['commit-tree', `${sha}^{tree}`, '-p', approval.baseSha, '-p', sha, '-m', 'merge']);
    gitIn(dir, ['update-ref', 'refs/heads/main', merged]);
    let advanced = service.getCard(id);
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: {
      ...advanced, metadata: { ...advanced.metadata, worktree: { ...advanced.metadata.worktree, baseSha: merged } },
    } }], 'test:merged-base');
    plantBoardPass(id, NO_CONTENT_REVISION);
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: {
      ...service.getCard(id), metadata: { ...service.getCard(id).metadata, commitDecisionPending: { ...pending, at: now++ } },
    } }], 'test:second-decision');
    return { dir, id, sha, merged, approval };
  }

  it('closes a card whose own audited commit landed and was merged into the target, once and without another audit', async () => {
    createService();
    let { dir, id, sha } = await landedAndMerged('merged-own');
    assert.equal(await contentRevisionOf(id), NO_CONTENT_REVISION);
    let args = { cardId: id, reason: 'The reviewed commit is merged' };
    let done = await service.completeCard(args);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(done.commitDecision.commits, [sha]);
    assert.equal((await service.completeCard(args)).idempotent, true);
    await drive();
    assert.equal(service.getCard(id).columnId, 'done');
    assert.equal(headOf(dir), sha);
    assert.equal(service.getCard(id).metadata.publication.commits.length, 1);
  });

  it('refuses no_commit for a landed approved commit and leaves the decision open for complete_card', async () => {
    createService();
    let { sha, id } = await landedAndMerged('merged-no-commit');
    let pending = service.getCard(id).metadata.commitDecisionPending;
    let refused = await service.commitCardForCard({ cardId: id, decision: 'no_commit', reason: 'Nothing changed.' }, {});
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error, 'commits_recorded');
    assert.equal(service.getCard(id).metadata.commitDecision, undefined);
    assert.deepEqual(service.getCard(id).metadata.commitDecisionPending, pending);
    let done = await service.completeCard({ cardId: id, reason: 'The reviewed commit is merged' });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.commitDecision.decision, 'committed');
    assert.deepEqual(done.commitDecision.commits, [sha]);
    await drive();
    assert.equal(service.getCard(id).columnId, 'done');
    assert.equal(service.getCard(id).metadata.publication.commits.length, 1);
  });

  it('releases a dependent card exactly once after a merged own commit closes its upstream, and repeats add nothing', async () => {
    createService();
    service.createOrUpdateCard({
      id: 'dependent-merged', title: 'Dependent', body: 'Work item.', columnId: 'in-progress', projectId: 'agent-portal',
      domain: 'backend', owner: 'orchestrator', acceptanceCriteria: ['Done'], actor: 'test',
    });
    let { sha, id } = await landedAndMerged('merged-dependency');
    assert.equal(service.linkDependency({ cardId: 'dependent-merged', dependsOn: ['merged-dependency'] }).ok, true);
    assert.equal(service.getCard('dependent-merged').lifecycle, 'blocked');
    let done = await service.completeCard({ cardId: id, reason: 'The reviewed commit is merged' });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(service.getCard('dependent-merged').lifecycle, 'blocked', 'still blocked before the close');
    await drive();
    assert.equal(service.getCard(id).columnId, 'done');
    assert.equal(service.getCard('dependent-merged').lifecycle, 'blocked', 'the release waits for the release tick');
    let released = service.releaseDependencies(DEFAULT_WORKFLOW_BOARD_ID).released;
    assert.deepEqual(released.map(entry => entry.cardId), ['dependent-merged'], 'the release tick releases the dependent card once');
    assert.equal(service.getCard('dependent-merged').lifecycle, 'queued');
    assert.equal(service.releaseDependencies(DEFAULT_WORKFLOW_BOARD_ID).released.length, 0, 'a further tick releases nothing');
    let again = await service.completeCard({ cardId: id, reason: 'The reviewed commit is merged' });
    assert.equal(again.idempotent, true, JSON.stringify(again));
    await drive();
    assert.equal(service.getCard(id).metadata.publication.commits.length, 1);
    assert.deepEqual(service.getCard(id).metadata.commitDecision.commits, [sha]);
    assert.equal(service.releaseDependencies(DEFAULT_WORKFLOW_BOARD_ID).released.length, 0);
  });

  it('refuses an idempotent close of a committed card in a rejection column, and of a closed no-commit card with another reason', async () => {
    createService();
    let { id } = await landedAndMerged('shortcut-rejected');
    let done = await service.completeCard({ cardId: id, reason: 'The reviewed commit is merged' });
    assert.equal(done.ok, true, JSON.stringify(done));
    sg.merge(`workflowCards/${id}`, { columnId: 'rejected' }, 'test:rejected-column');
    let rejected = await service.completeCard({ cardId: id, reason: 'The reviewed commit is merged' });
    assert.notEqual(rejected.idempotent, true, JSON.stringify(rejected));
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    let other = 'closed-no-commit';
    service.createOrUpdateCard({
      id: other, title: 'No commit', body: 'Work item.', columnId: 'done', projectId: 'agent-portal',
      domain: 'backend', owner: 'orchestrator', acceptanceCriteria: ['Done'], actor: 'test',
    });
    sg.merge(`workflowCards/${other}`, {
      metadata: { ...service.getCard(other).metadata, commitDecision: { decision: 'no_commit', reason: 'Nothing changed.' } },
    }, 'test:closed-no-commit');
    let reasoned = await service.completeCard({ cardId: other, reason: 'Another reason' });
    assert.equal(reasoned.ok, false, JSON.stringify(reasoned));
    assert.notEqual(reasoned.idempotent, true, JSON.stringify(reasoned));
  });

  it('refuses the landed approval when the card changed, the commit is unmatched or its work is not delivered', async () => {
    let cases = {
      'changed scope': (id, card) => ({ ...card, title: 'Changed scope' }),
      'changed manifest': (id, card) => ({ ...card, metadata: { ...card.metadata, commitManifest: ['other.js'] } }),
      'unmatched commit': (id, card) => ({ ...card, metadata: {
        ...card.metadata, publication: { ...card.metadata.publication, commits: card.metadata.publication.commits.map(entry => ({ ...entry, approvalId: 'foreign' })) },
      } }),
      'approval without a passed revision': (id, card) => ({ ...card, metadata: {
        ...card.metadata, commitApproval: { ...card.metadata.commitApproval, artifactRevision: 'never-audited' },
      } }),
    };
    for (let [name, change] of Object.entries(cases)) {
      createService();
      let id = `refuse-${name.replace(/\W+/g, '-')}`;
      await landedAndMerged(id);
      let card = service.getCard(id);
      sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: change(id, card) }], 'test:refuse');
      let result = await service.completeCard({ cardId: id, reason: 'Refuse' });
      assert.equal(result.ok, false, name);
      assert.equal(result.error, LANDED_REFUSAL_ERRORS[name], `${name}: ${JSON.stringify(result)}`);
      await drive();
      assert.notEqual(service.getCard(id).columnId, 'done', name);
    }
  });

  it('refuses the landed approval after dirty work, further commits, a revert or a missing audit of the current revision', async () => {
    let cases = {
      'dirty file': dir => fs.writeFileSync(path.join(dir, 'stray.js'), 'x\n'),
      'further unmerged commit': dir => gitIn(dir, ['commit', '-q', '--allow-empty', '-m', 'work after merge']),
      'revert on the card branch': dir => gitIn(dir, ['revert', '--no-edit', 'HEAD']),
      'no audit on the current revision': (dir, id) => plantBoardPass(id, 'another-revision'),
      'an audit hold': (dir, id) => {
        let card = service.getCard(id);
        sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: {
          ...card, metadata: { ...card.metadata, independentAudit: { status: 'held', reason: 'Held by the owner.' } },
        } }], 'test:audit-hold');
      },
    };
    for (let [name, change] of Object.entries(cases)) {
      createService();
      let id = `refuse-work-${name.replace(/\W+/g, '-')}`;
      let { dir } = await landedAndMerged(id);
      change(dir, id);
      let result = await service.completeCard({ cardId: id, reason: 'Refuse' });
      assert.equal(result.ok, false, name);
      assert.equal(result.error, LANDED_REFUSAL_ERRORS[name], `${name}: ${JSON.stringify(result)}`);
      await drive();
      assert.notEqual(service.getCard(id).columnId, 'done', name);
    }
  });

  it('refuses completion after manifest or artifact drift', async () => {
    createService();
    let dir = await plantAuditedCard('drift-commit');
    plantBoardPass('drift-commit', await contentRevisionOf('drift-commit'));
    await drive();
    let pending = service.getCard('drift-commit').metadata.commitDecisionPending;
    await recordApprovedCommits('drift-commit', [{ sha: 'abcdef1234567', at: pending.at + 1 }]);
    let card = service.getCard('drift-commit');
    sg.commit([{ op: 'set', path: 'workflowCards/' + card.id, value: {
      ...card, metadata: { ...card.metadata, commitManifest: ['other.js'] },
    } }], 'test:manifest-drift');
    let args = { cardId: card.id, reason: 'Complete' };
    assert.equal((await service.completeCard(args)).error, 'approval_stale');
    fs.writeFileSync(path.join(dir, 'late.txt'), 'changed');
    assert.equal((await service.completeCard(args)).error, 'audit_required');
  });

  it('holds Done when the recorded commit is no longer reachable from the card branch', async () => {
    createService();
    let dir = await plantAuditedCard('reset-branch');
    plantBoardPass('reset-branch', await contentRevisionOf('reset-branch'));
    await drive();
    let pending = service.getCard('reset-branch').metadata.commitDecisionPending;
    await recordApprovedCommits('reset-branch', [{ sha: '', at: pending.at + 1 }]);
    let args = { cardId: 'reset-branch', reason: 'Reviewed' };
    assert.equal((await service.completeCard(args)).ok, true);
    gitIn(dir, ['reset', '--soft', 'HEAD^']);
    assert.equal((await service.completeCard(args)).error, 'approval_stale');
    await drive();
    assert.notEqual(service.getCard(args.cardId).columnId, 'done');
  });

  it('closes a recorded decision once from publish after restart without reopening Git access', async () => {
    createService();
    let dir = await plantAuditedCard('restart-publish');
    plantBoardPass('restart-publish', await contentRevisionOf('restart-publish'));
    await drive();
    let pending = service.getCard('restart-publish').metadata.commitDecisionPending;
    await recordApprovedCommits('restart-publish', [{ sha: '', at: pending.at + 1 }]);
    let args = { cardId: 'restart-publish', reason: 'Reviewed' };
    assert.equal((await service.completeCard(args)).ok, true);
    let card = service.getCard(args.cardId);
    sg.commit([{ op: 'set', path: `workflowCards/${card.id}`, value: {
      ...card, columnId: 'commit-publish',
    } }], 'test:restart');
    let head = headOf(dir);
    let runs = service.getRunsForCard(card.id).length;
    createService();
    assert.equal(
      service.buildWorkItemPrompt(service.getCard(card.id)).includes('commitDecisionPending'), false,
    );
    await drive();
    let done = service.getCard(card.id);
    assert.equal(done.columnId, 'done');
    await drive();
    assert.equal(service.getCard(card.id).version, done.version);
    assert.equal(headOf(dir), head);
    assert.equal(service.getRunsForCard(card.id).length, runs);
  });

  it('rechecks the audit and manifest before the autonomous Done transition', async () => {
    createService();
    for (let failure of ['audit', 'manifest']) {
      let id = 'withdrawn-' + failure;
      await plantAuditedCard(id);
      plantBoardPass(id, await contentRevisionOf(id));
      await drive();
      let pending = service.getCard(id).metadata.commitDecisionPending;
      await recordApprovedCommits(id, [{ sha: 'abcdef1234567', at: pending.at + 1 }]);
      assert.equal((await service.completeCard({ cardId: id, reason: 'Reviewed' })).ok, true);
      let card = service.getCard(id);
      sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: {
        ...card, columnId: 'commit-publish',
      } }], 'test:publish');
      if (failure === 'audit') {
        sg.commit([{ op: 'set', path: 'workflowChecks/' + id, value: {
          cardId: id, checks: { audit: { status: 'failed' } },
        } }], 'test:withdraw-audit');
      } else {
        sg.commit([{ op: 'set', path: 'workflowCards/' + id, value: {
          ...card, columnId: 'commit-publish',
          metadata: { ...card.metadata, commitManifest: ['different.js'] },
        } }], 'test:change-manifest');
      }
      createService();
      await drive();
      assert.notEqual(service.getCard(id).columnId, 'done', failure);
      assert.equal((await service.completeCard({ cardId: id, reason: 'Reviewed' })).ok, false);
    }
  });

  it('invalidates research revisions when untracked bytes change with unchanged metadata', async () => {
    let repo = path.join(tmpDir, 'research-content');
    initRepo(repo);
    let file = path.join(repo, 'notes.txt');
    let timestamp = new Date('2020-01-01T00:00:00Z');
    fs.writeFileSync(file, 'alpha');
    fs.utimesSync(file, timestamp, timestamp);
    let before = fs.statSync(file);
    let revision = await workingRevision(repo);
    assert.ok(revision);

    fs.writeFileSync(file, 'bravo');
    fs.utimesSync(file, timestamp, timestamp);
    let after = fs.statSync(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    let changed = await workingRevision(repo);
    assert.ok(changed);
    assert.notEqual(changed.key, revision.key);
  });

  it('records research verification under the same revision used by the audit', async () => {
    createService();
    let repo = path.join(tmpDir, 'research');
    initRepo(repo);
    await plantAuditedCard('research', { worktree: false, signed: false });
    let card = service.getCard('research');
    let run = sg.get('workflowRuns/run-research');
    sg.commit([
      { op: 'set', path: 'workflowCards/research', value: { ...card, cwd: repo, columnId: 'in-progress' } },
      { op: 'set', path: 'workflowRuns/run-research', value: {
        ...run, status: 'running', completedAt: null, roleRouting: { stage: 'execute' },
      } },
    ], 'test:research-run');
    let tasks = new Map([['task-research', {
      id: 'task-research', status: 'completed', updatedAt: 980, events: [{ text: 'Research verified' }],
    }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks);
    let recorded = sg.get('workflowRuns/run-research');
    let revision = (await workingRevision(repo)).key;
    assert.equal(recorded.verification?.artifactRevision, revision);
    assert.equal(auditEvidence([recorded], null, revision)[0]?.source, 'executor');
    let render = () => service.prepareWorkItemPrompt(service.getCard(card.id), { stage: 'audit' });
    assert.match(await render(), /Research verified/);
    service.createOrUpdateCard({ cardId: card.id, checks: { tests: { status: 'passed' } } });
    let updates = sg.get(`workflowChecks/${card.id}`);
    assert.equal(updates.checks.tests.runId, undefined);
    assert.deepEqual(auditEvidence([recorded], updates, revision).map(item => item.source), ['executor']);
    service.createOrUpdateCard({ cardId: card.id, checks: {
      tests: { status: 'passed', runId: recorded.id, artifactRevision: revision },
    } }, agentPrincipal({ slug: 'worker' }));
    assert.doesNotMatch(await render(), /verified_update/);
    await service.updateWorkItem({ cardId: card.id, checks: { tests: {
      status: 'passed', runId: recorded.id, artifactRevision: revision, text: 'Mac 58/58 passed',
    } } });
    updates = sg.get(`workflowChecks/${card.id}`);
    assert.equal(updates.checks.tests.runId, recorded.id);
    assert.equal(updates.checks.tests.artifactRevision, revision);
    assert.deepEqual(auditEvidence([recorded], updates, revision).map(item => item.source),
      ['verified_update']);
    let promptText = await render();
    assert.match(promptText, /Mac 58\/58 passed/);
    assert.doesNotMatch(promptText, /Research verified/);
    sg.commit([{ op: 'set', path: 'workflowRuns/run-route-research', value: {
      id: 'run-route-research', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: card.id,
      status: 'running', taskIds: ['task-route-research'], startedAt: now++,
      roleRouting: { stage: 'orchestrate' },
    } }], 'test:route-research');
    let routingTasks = new Map([['task-route-research', {
      id: 'task-route-research', status: 'completed', updatedAt: now++,
      events: [{ text: 'WORKFLOW_RESULT: completed\nNEXT_STAGE: audit' }],
    }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, routingTasks);
    assert.equal(service.getCard(card.id).columnId, 'quality-audit');
    updates = sg.get(`workflowChecks/${card.id}`);
    assert.equal(updates.hostVerification?.source, 'host');
    assert.equal(updates.supersededExecutorRunId, recorded.id);
    assert.match(await render(), /Mac 58\/58 passed/);
    assert.doesNotMatch(await render(), /Research verified/);
    await sg.flushChatWrites();
    sg.flush();
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    sg.load();
    createService();
    updates = sg.get(`workflowChecks/${card.id}`);
    assert.equal(updates.hostVerification?.author, 'human');
    assert.match(await render(), /Mac 58\/58 passed/);
    assert.doesNotMatch(await render(), /Research verified/);
    let prompt;
    let runner = createAuditRunner({
      service: { getCard: id => service.getCard(id) }, stateGraph: { get: () => null, commit: () => {} },
      now: () => now++, deps: {
        artifactRevision: async () => ({ key: revision }), auditAgents: () => ['code-reviewer'],
        checksOf: () => updates, writeCard: () => {},
        delegateReview: async input => { prompt = input.prompt; return { taskId: 'review' }; },
      },
    });
    await runner.start({ card: service.getCard(card.id), runs: [recorded], board: {} }, {}, {});
    assert.match(prompt, /verified_update/);
    assert.match(prompt, /Mac 58\/58 passed/);
    assert.doesNotMatch(prompt, /Research verified/);
    service.createOrUpdateCard({ cardId: card.id, checks: { tests: {
      status: 'passed', runId: recorded.id, artifactRevision: revision, text: 'Worker replacement',
    } } }, agentPrincipal({ slug: 'worker' }));
    assert.doesNotMatch(await render(), /verified_update|Worker replacement|Research verified/);
    service.createOrUpdateCard({ cardId: card.id, checks: { tests: {
      status: 'passed', artifactRevision: revision, text: 'Unbound host claim',
    } } });
    assert.doesNotMatch(await render(), /verified_update|Unbound host claim|Research verified/);
    service.createOrUpdateCard({ cardId: card.id, checks: { tests: { status: 'passed' } } });
    assert.doesNotMatch(await render(), /Research verified|Mac 58\/58 passed/);
    sg.commit([{ op: 'set', path: 'workflowRuns/run-research-new', value: {
      ...recorded, id: 'run-research-new', startedAt: recorded.startedAt + 1,
      completedAt: recorded.completedAt + 1,
      verification: { artifactRevision: revision, text: 'New execution result' },
    } }], 'test:new-execution');
    let newPrompt = await render();
    assert.match(newPrompt, /New execution result/);
    assert.doesNotMatch(newPrompt, /Mac 58\/58 passed|Research verified|verified_update/);
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'changed');
    assert.deepEqual(auditEvidence([recorded], updates, (await workingRevision(repo)).key), []);
  });

  it('reads late host evidence for the same artifact before audit without granting workers access', async () => {
    createService();
    let repo = path.join(tmpDir, 'late-evidence');
    initRepo(repo);
    await plantAuditedCard('late', { worktree: false, signed: false });
    let card = service.getCard('late');
    let run = sg.get('workflowRuns/run-late');
    let revision = (await workingRevision(repo)).key;
    sg.commit([
      { op: 'set', path: 'workflowCards/late', value: { ...card, cwd: repo, columnId: 'in-progress' } },
      { op: 'set', path: 'workflowRuns/run-late', value: {
        ...run, roleRouting: { stage: 'execute' }, verification: { artifactRevision: revision, text: 'ps EPERM' },
      } },
      { op: 'set', path: 'workflowRuns/route-late', value: {
        id: 'route-late', cardId: 'late', boardId: DEFAULT_WORKFLOW_BOARD_ID, status: 'running',
        taskIds: ['route-task'], roleRouting: { stage: 'orchestrate', agent: 'orchestrator' },
      } },
    ]);
    let args = { action: 'get_board', boardId: DEFAULT_WORKFLOW_BOARD_ID, projectId: 'agent-portal', cardId: 'late' };
    let read = async (slug, taskId) => {
      let result = await handleWorkflowBoardTool(null, 'workflow_board', args, 'mcp', {
        workflowService: service, context: { verifiedSlug: slug, verifiedTaskId: taskId },
      });
      return JSON.parse(result.content[0].text).result.executionEvidence;
    };
    let before = await read('orchestrator', 'route-task');
    assert.deepEqual(before.hostChecks, []);
    assert.equal(before.executorClaims[0].text, 'ps EPERM');
    let prompt = await service.prepareWorkItemPrompt(service.getCard('late'), { stage: 'orchestrate' });
    assert.match(prompt, /workflow_board get_board with boardId=/);
    let checks = { tests: { status: 'passed', runId: run.id, artifactRevision: revision, text: 'host pass' } };
    await service.updateWorkItem({ cardId: 'late', checks });
    let after = await read('orchestrator', 'route-task');
    assert.equal(after.hostChecks[0].runId, run.id);
    assert.deepEqual(after.executorClaims, []);
    assert.equal(await read('backend-engineer', 'route-task'), undefined);
    assert.equal(await read('orchestrator', 'foreign-task'), undefined);
    sg.commit([{ op: 'set', path: 'workflowRuns/audit-late', value: {
      id: 'audit-late', cardId: 'late', boardId: DEFAULT_WORKFLOW_BOARD_ID, status: 'running',
      taskIds: ['audit-task'], roleRouting: { stage: 'audit', agent: 'code-reviewer' },
    } }]);
    assert.equal((await read('code-reviewer', 'audit-task')).hostChecks[0].runId, run.id);
    let auditPrompt = await service.prepareWorkItemPrompt(service.getCard('late'), { stage: 'audit' });
    assert.match(auditPrompt, /host pass/);
    let dispatched;
    let runner = createAuditRunner({
      service: { getCard: id => service.getCard(id) }, stateGraph: { get: () => null, commit: () => {} },
      now: () => now++, deps: {
        artifactRevision: async () => ({ key: revision }), auditAgents: () => ['code-reviewer'],
        checksOf: () => sg.get('workflowChecks/late'), writeCard: () => {},
        delegateReview: async input => { dispatched = input.prompt; return { taskId: 'audit-task' }; },
      },
    });
    await runner.start({ card: service.getCard('late'), runs: [sg.get('workflowRuns/run-late')], board: {} },
      { requestedBy: 'human' }, {});
    assert.match(dispatched, /host pass/);
    assert.doesNotMatch(dispatched, /ps EPERM/);
    await service.updateWorkItem({
      cardId: 'late',
      expectedVersion: service.getCard('late').version,
      checks: {
        tests: {
          ...checks.tests,
          status: 'failed',
          text: 'Mac verification failed',
        },
      },
    });
    assert.equal((await read('orchestrator', 'route-task')).hostChecks[0].passed, false);
    let failed = await service.prepareWorkItemPrompt(service.getCard('late'), { stage: 'audit' });
    assert.match(failed, /Mac verification failed/);
    assert.doesNotMatch(failed, /host pass/);
    await assert.rejects(service.updateWorkItem({
      cardId: 'late',
      checks: { tests: { ...checks.tests, runId: 'foreign' } },
    }), /latest execution/);
    assert.equal((await read('orchestrator', 'route-task')).hostChecks[0].passed, false);
    await service.updateWorkItem({
      cardId: 'late',
      expectedVersion: service.getCard('late').version,
      checks,
    });
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'changed');
    assert.deepEqual((await read('orchestrator', 'route-task')).hostChecks, []);
    assert.doesNotMatch(await service.prepareWorkItemPrompt(service.getCard('late'), { stage: 'audit' }), /host pass/);
  });

  it('requires a current audit without a worktree, including at the Done transition', async () => {
    createService({ ahead: 0 });
    let repo = path.join(tmpDir, 'research-drift');
    initRepo(repo);
    await plantAuditedCard('research-drift', { worktree: false, signed: false });
    let card = service.getCard('research-drift');
    sg.commit([{ op: 'set', path: 'workflowCards/research-drift', value: { ...card, cwd: repo } }]);
    plantBoardPass(card.id, (await workingRevision(repo)).key);
    await drive();
    let args = { cardId: card.id, reason: 'Reviewed research' };
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'changed');
    assert.equal((await service.completeCard(args)).error, 'audit_required');
    assert.equal((await service.commitCardForCard({ ...args, decision: 'no_commit' })).error,
      'audit_required');
    plantBoardPass(card.id, (await workingRevision(repo)).key);
    assert.equal((await service.completeCard(args)).ok, true);
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'changed again');
    await drive();
    assert.notEqual(service.getCard(card.id).columnId, 'done');
    assert.equal((await service.completeCard(args)).error, 'audit_required');
  });

  // A decided card, moved to the publish column, with a later run that raised an escalation.
  async function decideThenEscalate(id, { runStatus, kind }) {
    createService({ ahead: 0 });
    await plantAuditedCard(id);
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
    await plantAuditedCard('rested');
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
    let wtPath = await plantAuditedCard('split');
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
    let wtPath = await plantAuditedCard('owner-audit', { signed: false });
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
    await plantAuditedCard('woken');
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

  // A person's answer put the held card back into the orchestrate column, where the orchestrator decided it.
  async function decideInOrchestrateColumn(id) {
    let wtPath = await plantAuditedCard(id);
    await drive();
    let card = service.getCard(id);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${id}`,
      value: {
        ...card,
        columnId: 'ready',
        metadata: {
          ...card.metadata,
          returns: [],
        },
      },
    }], 'test:returned');
    let decision = await service.commitCardForCard({
      cardId: id,
      decision: 'no_commit',
      reason: 'docs only',
    }, {});
    assert.equal(decision.ok, true, decision.reason);
    return wtPath;
  }

  it('keeps an audited, uncommitted diff and its approval when a turn moves the card to an execute stage without a request', async () => {
    createService();
    let wtPath = await plantAuditedCard('moved');
    fs.writeFileSync(path.join(wtPath, 'product.js'), 'export let value = 1;\n');
    plantBoardPass('moved', await contentRevisionOf('moved'));
    await drive();
    let card = service.getCard('moved');
    let hold = card.metadata.commitDecisionPending;
    assert.equal(hold.runId, 'run-moved');
    sg.commit([
      {
        op: 'set',
        path: 'workflowCards/moved',
        value: {
          ...card,
          columnId: 'ready',
          metadata: {
            ...card.metadata,
            returns: [],
          },
        },
      },
      {
        op: 'set',
        path: 'workflowRuns/turn-moved',
        value: {
          schema: 'workflow-run/v1',
          id: 'turn-moved',
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: 'moved',
          status: 'running',
          taskIds: ['task-turn'],
          startedAt: now,
          leaseOwner: 'orchestrator',
          projectOrchestrator: 'agent-portal',
          roleRouting: {
            stage: 'orchestrate',
            agent: 'orchestrator',
          },
        },
      },
    ], 'test:turn');
    let moved = await service.requestWorkflowTransition({
      cardId: 'moved',
      toColumnId: 'in-progress',
      reason: 'A new round.',
    }, { principal: agentPrincipal({ slug: 'orchestrator' }) });
    assert.equal(moved.status, 'accepted', JSON.stringify(moved.gateResult));
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map([
      ['task-turn', {
        id: 'task-turn',
        status: 'completed',
        completedAt: now,
        events: [{ text: 'Moved.\nWORKFLOW_RESULT: completed' }],
      }],
    ]));

    card = service.getCard('moved');
    assert.equal(card.columnId, 'in-progress');
    assert.ok(card.metadata.returns.some(item => item.routed && !item.consumedAt), 'the orchestrator is asked again');
    assert.deepEqual(card.metadata.commitDecisionPending, hold);
    assert.equal(checksOf('moved').audit.status, 'passed');
    assert.equal(card.metadata.commitApproval, undefined, 'no commit approval appears');
    assert.equal(fs.readFileSync(path.join(wtPath, 'product.js'), 'utf8'), 'export let value = 1;\n');
    assert.equal((await reviewWith('moved', ['product.js'])).ok, true, 'the audited diff can still be committed');
    assert.equal(service.enqueueWorkItem(service.ensureBoard(), card, {}).ok, false, 'no executor may change the diff');
  });

  // Every turn gets a task that runs until the test ends it.
  function createWorkingService(options) {
    // MAIN decides on one stop at a time: what an earlier case of the same test left would take its session.
    let left = ['workflowCards', 'workflowRuns', 'workflowLeases', 'workflowQueueEntries']
      .flatMap(name => Object.keys(sg.get(name) ?? {}).map(id => ({ op: 'delete', path: `${name}/${id}` })));
    if (left.length) sg.commit(left, 'test:clear');
    createService(options);
    delegate = () => `task-turn-${++idSeq}`;
  }

  it('keeps the reply to a card whose recorded decision does not close it while the board is full', async () => {
    createWorkingService();
    let wtPath = await decideInOrchestrateColumn('refused');
    fs.writeFileSync(path.join(wtPath, 'late.js'), 'export let late = true;\n');
    await workOff('refused');
    assert.equal(service.getCard('refused').metadata.orchestratorBlock?.cause, 'undecided');
    let before = runsOf('refused').length;

    let free = fillBoard();
    service.replyToCard({ cardId: 'refused', body: 'Review the new file.' });
    await ticks(4);
    assert.equal(runsOf('refused').length, before);
    assert.equal(service.listQueueEntries(DEFAULT_WORKFLOW_BOARD_ID).filter(entry => entry.cardId === 'refused').length, 1);

    free();
    await workOff('refused');
    assert.equal(runsOf('refused').length, before + 1, 'the reply gets its turn, and only one');
    assert.equal(service.getCard('refused').metadata.orchestratorBlock?.cause, 'undecided');
  });

  async function ticks(count) {
    for (let tick = 0; tick < count; tick++) {
      now += 60_000;
      await service.reconcileTick.tickOnce();
    }
  }

  // No process has this id on the test host, so a dead turn's recorded process is proven ended.
  const ENDED_PROCESS_PID = 2_147_483_000;

  // A diagnosis that ends well approves a new session.
  function recoveryAnswer(run, status) {
    if (status !== 'completed' || !run.diagnostic) return {};
    return {
      recoveryFinal: `RECOVERY_DECISION: ${JSON.stringify({
        runId: run.recoveryFor,
        action: 'new_session',
        cause: 'The process died.',
        evidence: 'Its record.',
        completed: 'Nothing.',
        brief: 'Decide on the card.',
      })}`,
    };
  }

  function endTurns(id, status = 'completed') {
    for (let run of runsOf(id).filter(item => item.status === 'running')) {
      for (let taskId of run.taskIds) {
        sg.merge(`tasks/${taskId}`, {
          id: taskId,
          status,
          ...(status === 'completed' ? {} : { error: 'The turn died.', pid: ENDED_PROCESS_PID }),
          completedAt: now++,
          events: status !== 'completed' ? [] : [{ text: 'Nothing to do.\nWORKFLOW_RESULT: completed' }],
          ...recoveryAnswer(run, status),
        }, 'test:ended');
      }
    }
  }

  // The board works until the card rests; its turns decide nothing.
  async function workOff(id) {
    for (let pass = 0; pass < 6; pass++) {
      await ticks(1);
      endTurns(id);
    }
  }

  // Another card takes the only slot of the board; the returned function frees it.
  function fillBoard() {
    service.createOrUpdateCard({
      id: 'busy',
      title: 'Busy',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      actor: 'test',
    });
    let occupy = status => sg.commit([
      {
        op: 'set',
        path: 'workflowRuns/run-busy',
        value: {
          schema: 'workflow-run/v1',
          id: 'run-busy',
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: 'busy',
          status,
          taskIds: ['task-busy'],
          startedAt: now,
          updatedAt: now + 3_600_000,
        },
      },
      {
        op: 'set',
        path: 'tasks/task-busy',
        value: {
          id: 'task-busy',
          status,
        },
      },
    ], 'test:busy');
    occupy('running');
    service.updateWorkflowBoard({ automation: { globalParallelLimit: 1 } }, { gatedBy: 'board.control' });
    return () => occupy('completed');
  }

  let reply = (cardId, body) => service.replyToCard({ cardId, body });
  let count = (text, part) => text.split(part).length - 1;
  let queued = id => service.listQueueEntries(DEFAULT_WORKFLOW_BOARD_ID).filter(entry => entry.cardId === id).length;

  // The new turns of a card since `before`, with every named text once in the prompt of the first.
  function assertOneTurn(id, before, texts, name) {
    assert.equal(runsOf(id).length, before + 1, `${name}: one turn`);
    assert.equal(prompts.length, 1, name);
    for (let text of texts) assert.equal(count(prompts[0], text), 1, `${name}: ${text}`);
  }

  it('gives a reply that waited in the queue to its turn, whatever decision the card has', async () => {
    let decisions = {
      'a decision that does not hold': async () => {
        let wtPath = await decideInOrchestrateColumn('c');
        fs.writeFileSync(path.join(wtPath, 'late.js'), 'export let late = true;\n');
        return 'ready';
      },
      'an open decision': async () => {
        await plantAuditedCard('c');
        await drive();
        return 'quality-audit';
      },
      'no decision': async () => {
        await plantAuditedCard('c', { signed: false });
        let card = service.getCard('c');
        sg.commit([{ op: 'set', path: 'workflowCards/c', value: { ...card, columnId: 'ready' } }], 'test:ready');
        return 'ready';
      },
    };
    for (let [name, prepare] of Object.entries(decisions)) {
      createWorkingService();
      let columnId = await prepare();
      await workOff('c');
      let before = runsOf('c').length;
      let free = fillBoard();
      reply('c', 'REPLY-ONE');
      await ticks(2);
      reply('c', 'REPLY-TWO');
      await ticks(2);
      assert.deepEqual([runsOf('c').length, queued('c')], [before, 1], name);
      prompts.length = 0;
      free();
      await workOff('c');
      assertOneTurn('c', before, ['REPLY-ONE', 'REPLY-TWO'], name);
      assert.ok(prompts[0].indexOf('REPLY-ONE') < prompts[0].indexOf('REPLY-TWO'), name);
      assert.equal(service.getCard('c').columnId, columnId, name);

      prompts.length = 0;
      reply('c', 'REPLY-THREE');
      await workOff('c');
      assertOneTurn('c', before + 1, ['REPLY-THREE'], name);
      assert.doesNotMatch(prompts[0], /REPLY-ONE|REPLY-TWO/, 'a read reply is not shown again');
      sg.commit([{ op: 'delete', path: 'workflowCards/c' }, ...runsOf('c').map(run => ({ op: 'delete', path: `workflowRuns/${run.id}` }))], 'test:next');
      fs.rmSync(path.join(tmpDir, 'worktrees'), { recursive: true, force: true });
    }
  });

  it('keeps a queued reply over a pause of the card', async () => {
    createWorkingService();
    let wtPath = await decideInOrchestrateColumn('paused');
    fs.writeFileSync(path.join(wtPath, 'late.js'), 'export let late = true;\n');
    await workOff('paused');
    let before = runsOf('paused').length;
    let free = fillBoard();
    reply('paused', 'REPLY-ONE');
    await ticks(2);
    await service.controlWorkItem({ cardId: 'paused', action: 'pause' });
    free();
    prompts.length = 0;
    await ticks(3);
    assert.equal(runsOf('paused').length, before);
    await service.resumeWorkItem({ cardId: 'paused' });
    await workOff('paused');
    assertOneTurn('paused', before, ['REPLY-ONE'], 'after the pause');
  });

  it('closes a decided card only after its turn has read the reply of a person', async () => {
    let cases = {
      'before the closing pass in the orchestrate column': async () => {
        await decideInOrchestrateColumn('c');
        reply('c', 'REPLY-ONE');
      },
      'before the closing pass in the audit column': async () => {
        await plantAuditedCard('c');
        await drive();
        sg.merge('workflowCards/c', { metadata: { ...service.getCard('c').metadata, returns: [] } }, 'test:read');
        assert.equal((await service.commitCardForCard({ cardId: 'c', decision: 'no_commit', reason: 'docs only' }, {})).ok, true);
        reply('c', 'REPLY-ONE');
        assert.equal(service.getCard('c').columnId, 'quality-audit');
      },
      'queued while a changed file is restored': async () => {
        let wtPath = await decideInOrchestrateColumn('c');
        fs.writeFileSync(path.join(wtPath, 'late.js'), 'export let late = true;\n');
        await workOff('c');
        let free = fillBoard();
        reply('c', 'REPLY-ONE');
        await ticks(2);
        fs.rmSync(path.join(wtPath, 'late.js'));
        await ticks(2);
        assert.equal(service.getCard('c').columnId, 'ready');
        free();
      },
      'queued before the decision is recorded': async () => {
        await plantAuditedCard('c');
        await drive();
        sg.merge('workflowCards/c', { metadata: { ...service.getCard('c').metadata, returns: [] } }, 'test:read');
        let free = fillBoard();
        reply('c', 'REPLY-ONE');
        await ticks(2);
        assert.equal((await service.commitCardForCard({ cardId: 'c', decision: 'no_commit', reason: 'docs only' }, {})).ok, true);
        await ticks(2);
        assert.notEqual(service.getCard('c').columnId, 'done');
        free();
      },
    };
    for (let [name, prepare] of Object.entries(cases)) {
      createWorkingService();
      await prepare();
      let before = runsOf('c').length;
      prompts.length = 0;
      await workOff('c');
      assertOneTurn('c', before, ['REPLY-ONE'], name);
      assert.equal(service.getCard('c').columnId, 'done', name);
      sg.commit([{ op: 'delete', path: 'workflowCards/c' }, ...runsOf('c').map(run => ({ op: 'delete', path: `workflowRuns/${run.id}` }))], 'test:next');
      fs.rmSync(path.join(tmpDir, 'worktrees'), { recursive: true, force: true });
    }
  });

  it('does not hold a decided card open for a note of the host or an instruction of an agent', async () => {
    let writers = {
      host: daemonPrincipal(),
      agent: agentPrincipal({ slug: 'orchestrator' }),
    };
    for (let [name, principal] of Object.entries(writers)) {
      createWorkingService();
      await decideInOrchestrateColumn(name);
      assert.equal(service.replyToCard({ cardId: name, body: 'A note.' }, { principal }).ok, true, name);
      await drive();
      assert.equal(service.getCard(name).columnId, 'done', name);
    }
    createWorkingService();
    await decideInOrchestrateColumn('relayed');
    service.replyToCard({ cardId: 'relayed', body: 'Wait.', source: 'tracker row 1' }, { principal: daemonPrincipal() });
    await drive();
    assert.equal(service.getCard('relayed').columnId, 'ready', 'the owner wrote it on the row');
  });

  it('gives a reply to the next turn when its own turn never started', async () => {
    createWorkingService();
    await decideInOrchestrateColumn('unstarted');
    let start = delegate;
    delegate = () => {
      throw new Error('Unknown resource group.');
    };
    reply('unstarted', 'REPLY-ONE');
    await ticks(3);
    assert.ok(prompts.length >= 1);
    assert.equal(runsOf('unstarted').some(run => run.status === 'completed' && run.leaseOwner === 'orchestrator'), false);
    assert.notEqual(service.getCard('unstarted').columnId, 'done', 'nobody has read the reply');
    delegate = start;
    prompts.length = 0;
    reply('unstarted', 'REPLY-TWO');
    await workOff('unstarted');
    assert.equal(count(prompts[0], 'REPLY-ONE'), 1);
    assert.equal(count(prompts[0], 'REPLY-TWO'), 1);
    assert.equal(service.getCard('unstarted').columnId, 'done');
  });

  // A card whose only child card is closed.
  function plantParent(id, column) {
    for (let [cardId, columnId, parentCardId] of [[id, column, null], [`child-${id}`, 'done', id]]) {
      service.createOrUpdateCard({
        id: cardId,
        title: cardId,
        body: 'Work item.',
        columnId: 'ready',
        projectId: 'agent-portal',
        domain: 'backend',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
        parentCardId,
        actor: 'test',
      });
      sg.merge(`workflowCards/${cardId}`, { columnId }, 'test:column');
    }
  }

  it('gives a reply on a card with a closed child to a turn, also when the live wake was not taken', async () => {
    for (let column of ['ready', 'quality-audit']) {
      let id = `parent-${column}`;
      createWorkingService();
      plantParent(id, column);
      reply(id, 'REPLY-ONE');
      await ticks(2);
      assert.equal(prompts.length, 1, id);
      reply(id, 'REPLY-TWO');
      await ticks(1);
      assert.equal(prompts.length, 1, `${id}: the turn still runs`);
      endTurns(id);
      await ticks(3);
      assert.equal(prompts.length, 2, id);
      assert.equal(count(prompts[1], 'REPLY-TWO'), 1, id);
      assert.doesNotMatch(prompts[1], /REPLY-ONE/, id);
      await workOff(id);
      assert.equal(prompts.length, 2, `${id}: no further turn`);
    }
  });

  // What the board reports to a parent: the child that closed, or the question of a blocked one.
  function deliverFromChild(id, eventId, kind = 'completed') {
    let { metadata } = service.getCard(id);
    sg.merge(`workflowCards/${id}`, {
      metadata: {
        ...metadata,
        returns: coalesceReturnEvents(metadata.returns, normalizeWorkflowReturnEvent({
          kind,
          detail: `CHILD-${eventId}.`,
          correlationId: id,
          eventId,
          payload: { fromCardId: `child-${id}` },
        }, { routed: true })),
      },
    }, 'test:child');
  }

  it('starts one turn for each result or question of a child card on a split card', async () => {
    for (let column of ['ready', 'quality-audit', 'in-progress']) {
      for (let kind of ['completed', 'blocked']) {
        let id = `woken-${column}-${kind}`;
        createWorkingService();
        plantParent(id, column);
        deliverFromChild(id, `1-${id}`, kind);
        await ticks(3);
        assert.equal(prompts.length, 1, id);
        assert.equal(count(prompts[0], `CHILD-1-${id}.`), 1, id);
        deliverFromChild(id, `2-${id}`, kind);
        endTurns(id);
        await ticks(3);
        assert.equal(prompts.length, 2, id);
        assert.equal(count(prompts[1], `CHILD-2-${id}.`), 1, id);
        await workOff(id);
        assert.equal(prompts.length, 2, `${id}: no further turn`);
        let { version } = service.getCard(id);
        await ticks(4);
        assert.equal(service.getCard(id).version, version, `${id}: later passes write nothing`);
      }
    }
  });

  it('starts no turn for a child result on a card that is paused, stopped, decided or closed', async () => {
    let block = (id, metadata) => sg.merge(`workflowCards/${id}`, {
      metadata: {
        ...service.getCard(id).metadata,
        ...metadata,
      },
    }, 'test:held');
    let holds = {
      paused: async id => assert.equal((await service.controlWorkItem({ cardId: id, action: 'pause' })).ok, true),
      stopped: async id => block(id, {
        orchestratorBlock: {
          cause: 'owner_stop',
          detail: 'Stopped by the owner.',
          at: now,
        },
      }),
      decided: async id => block(id, {
        commitDecision: {
          decision: 'no_commit',
          reason: 'docs only',
          at: now,
        },
      }),
      done: async id => sg.merge(`workflowCards/${id}`, { columnId: 'done' }, 'test:held'),
      rejected: async id => sg.merge(`workflowCards/${id}`, { columnId: 'rejected' }, 'test:held'),
    };
    for (let column of ['ready', 'quality-audit', 'in-progress']) {
      for (let [name, hold] of Object.entries(holds)) {
        // Nothing closes a card in an execute column, so a decision holds nothing there.
        if (name === 'decided' && column === 'in-progress') continue;
        let id = `${name}-${column}`;
        createWorkingService();
        plantParent(id, column);
        await hold(id);
        deliverFromChild(id, `1-${id}`);
        await ticks(3);
        let { version } = service.getCard(id);
        await ticks(4);
        assert.equal(prompts.length, 0, id);
        assert.equal(service.getCard(id).version, version, `${id}: later passes write nothing`);
      }
    }
  });

  // Only the authorized continuation can read the work inbox. MAIN sees a diagnosis request.
  async function nextWorkTurn(id, { replyDuringDiagnosis = false } = {}) {
    let failed = runsOf(id).findLast(run => run.status === 'running');
    let before = prompts.length;
    let diagnosis;
    for (let pass = 0; pass < 6; pass++) {
      now += 3_600_000;
      await ticks(1);
      assert.notEqual(service.getCard(id).columnId, 'done', id);
      let turn = runsOf(id).findLast(run => run.status === 'running');
      if (!turn || turn.id === failed.id) continue;
      if (!turn.diagnostic) {
        assert.equal(prompts.length, before + (diagnosis ? 2 : 1), id);
        if (diagnosis) assert.equal(turn.recoveryDecision, diagnosis.id, id);
        if (replyDuringDiagnosis) assert.equal(count(prompts.at(-1), 'REPLY-LATE'), 1, id);
        return prompts.at(-1);
      }
      assert.equal(diagnosis, undefined, id);
      diagnosis = turn;
      assert.equal(turn.projectOrchestrator, 'main', id);
      assert.equal(turn.recoveryFor, failed.id, id);
      assert.doesNotMatch(prompts.at(-1), /CHILD-RESULT\.|REPLY-ONE/);
      assert.ok(!service.getCard(id).metadata.returns.some(item => item.readBy === turn.id), id);
      if (replyDuringDiagnosis) {
        wakes = [];
        reply(id, 'REPLY-LATE');
        await ticks(1);
        assert.deepEqual(wakes, [], 'a new reply waits for the authorized continuation');
      }
      let [taskId] = turn.taskIds;
      let recoveryFinal = 'RECOVERY_DECISION: ' + JSON.stringify({
        runId: failed.id, action: 'new_session', cause: 'Lost conversation', evidence: 'Checked transcript',
        completed: 'Previous work saved', brief: 'Review remaining input on the same card.',
      });
      sg.merge(`tasks/${taskId}`, { id: taskId, status: 'done', completedAt: now++, recoveryFinal }, 'test:diagnosis');
    }
    assert.fail(`${id}: ${JSON.stringify(service.getCard(id).metadata.orchestratorBlock)}`);
  }

  it('gives the results of child cards again when the turn that got them died, and only then', async () => {
    for (let column of ['ready', 'quality-audit']) {
      for (let status of ['error', 'lost', 'completed']) {
        let id = `results-${column}-${status}`;
        createWorkingService();
        service.updateWorkflowBoard({ automation: { decompositionClosesParent: false } }, { gatedBy: 'board.control' });
        plantParent(id, column);
        let { metadata } = service.getCard(id);
        sg.merge(`workflowCards/${id}`, {
          metadata: {
            ...metadata,
            returns: [normalizeWorkflowReturnEvent({
              kind: 'completed',
              detail: 'CHILD-RESULT.',
              correlationId: id,
              eventId: `result-${id}`,
              payload: { fromCardId: `child-${id}` },
            }, { routed: true })],
          },
        }, 'test:child');
        await ticks(2);
        assert.equal(prompts.length, 1, id);
        assert.equal(count(prompts[0], 'CHILD-RESULT.'), 1, id);
        endTurns(id, status);
        if (status === 'completed') reply(id, 'REPLY-ONE');
        let next = await nextWorkTurn(id);
        assert.equal(count(next, 'CHILD-RESULT.'), status === 'completed' ? 0 : 1, id);
        let delivered = prompts.length;
        endTurns(id);
        await ticks(1);
        reply(id, 'REPLY-TWO');
        await ticks(2);
        assert.equal(prompts.length, delivered + 1, id);
        assert.equal(count(prompts.at(-1), 'CHILD-RESULT.'), 0, `${id}: a turn has read it`);
        await workOff(id);
      }
    }
  });

  it('gives a reply that comes during a turn to the next one', async () => {
    createWorkingService();
    let wtPath = await decideInOrchestrateColumn('during');
    fs.writeFileSync(path.join(wtPath, 'late.js'), 'export let late = true;\n');
    reply('during', 'REPLY-ONE');
    await ticks(2);
    let before = runsOf('during').length;
    assert.equal(runsOf('during').at(-1).status, 'running');
    assert.equal(prompts.length, 1);
    reply('during', 'REPLY-TWO');
    prompts.length = 0;
    await workOff('during');
    assertOneTurn('during', before, ['REPLY-TWO'], 'the next turn');
    assert.doesNotMatch(prompts[0], /REPLY-ONE/);
  });

  it('gives a reply to the next turn when the turn that read it died', async () => {
    for (let status of ['error', 'cancelled', 'lost']) {
      for (let live of [false, true]) {
        let id = `${status}-${live ? 'live' : 'listed'}`;
        createWorkingService();
        await decideInOrchestrateColumn(id);
        reply(id, live ? 'REPLY-ZERO' : 'REPLY-ONE');
        await ticks(2);
        assert.equal(prompts.length, 1, id);
        if (live) {
          wakes = [];
          reply(id, 'REPLY-ONE');
          await ticks(2);
          assert.equal(wakes.length, 1, id);
        }
        endTurns(id, status);
        let next = await nextWorkTurn(id);
        let delivered = prompts.length;
        await workOff(id);
        assert.equal(prompts.length, delivered, `${id}: no duplicate`);
        assert.equal(count(next, 'REPLY-ONE'), 1, id);
        assert.equal(service.getCard(id).columnId, 'done', id);
      }
    }
  });

  // A card in the orchestrate or the audit column whose decision is open or recorded, with no return left to read.
  async function plantForReply(id, column, decided) {
    if (column === 'ready' && decided) {
      await decideInOrchestrateColumn(id);
      return;
    }
    await plantAuditedCard(id);
    await drive();
    let card = service.getCard(id);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${id}`,
      value: {
        ...card,
        columnId: column,
        metadata: {
          ...card.metadata,
          returns: [],
        },
      },
    }], 'test:read');
    if (decided) assert.equal((await service.commitCardForCard({ cardId: id, decision: 'no_commit', reason: 'docs only' }, {})).ok, true);
  }

  const REPLY_CASES = ['ready', 'quality-audit'].flatMap(column => [true, false].map(decided => ({
    column,
    decided,
    id: `${column}-${decided ? 'decided' : 'open'}`,
  })));

  it('gives a reply again after the turn that read it was stopped or handed off', async () => {
    let ends = {
      stop: async id => {
        await service.controlWorkItem({ cardId: id, action: 'stop' });
        endTurns(id, 'cancelled');
      },
      handoff: async id => {
        let taskIds = runsOf(id).filter(run => run.status === 'running').flatMap(run => run.taskIds);
        let board = service.ensureBoard();
        sg.merge(`workflowBoards/${board.id}`, {
          columns: board.columns.map(item => item.id === service.getCard(id).columnId ? {
            ...item,
            automation: {
              ...item.automation,
              agents: ['orchestrator', 'main-orchestrator'],
            },
          } : item),
        }, 'test:workers');
        let { choices } = service.ownerControls.list({ cardId: id }, {}).actions.find(item => item.action === 'handoff');
        let result = await service.ownerControls.apply({
          cardId: id,
          action: 'handoff',
          commandId: `handoff-${id}`,
          expectedVersion: service.getCard(id).version,
          params: { agent: choices[0] },
          reason: 'Another worker.',
        }, {});
        assert.equal(result.status, 'handoff_pending', JSON.stringify(result));
        for (let taskId of taskIds) sg.merge(`tasks/${taskId}`, { id: taskId, status: 'cancelled' }, 'test:ended');
      },
    };
    for (let [action, end] of Object.entries(ends)) {
      for (let { column, decided, id: name } of REPLY_CASES) {
        let id = `${action}-${name}`;
        createWorkingService({ reuseWorktree: true });
        await plantForReply(id, column, decided);
        reply(id, 'REPLY-ONE');
        await ticks(2);
        assert.equal(prompts.length, 1, id);
        await end(id);
        if (action === 'stop') {
          now += 3_600_000;
          await ticks(2);
          assert.equal(prompts.length, 1, 'a stop of a person holds until a person writes again');
          reply(id, 'REPLY-TWO');
        }
        for (let pass = 0; prompts.length < 2 && pass < 6; pass++) {
          now += 3_600_000;
          await ticks(1);
          assert.notEqual(service.getCard(id).columnId, 'done', id);
        }
        assert.match(prompts[1] ?? '', /that no turn has read[^]*REPLY-ONE/, id);
        await workOff(id);
        if (decided) assert.equal(service.getCard(id).columnId, 'done', id);
      }
    }
  });

  it('gives a reply again after the owner amended the scope of the running turn', async () => {
    for (let { column, decided, id } of REPLY_CASES) {
      createWorkingService({ reuseWorktree: true });
      await plantForReply(id, column, decided);
      reply(id, 'REPLY-ONE');
      await ticks(2);
      assert.equal(prompts.length, 1, id);
      let result = await service.ownerControls.apply({
        cardId: id,
        action: 'amend_scope',
        commandId: `amend-${id}`,
        expectedVersion: service.getCard(id).version,
        params: { acceptanceCriteria: ['Done', 'With a margin'] },
        reason: 'More to do.',
      }, {});
      assert.equal(result.status, 'scope_amended', JSON.stringify(result));
      endTurns(id, 'cancelled');
      for (let pass = 0; prompts.length < 2 && pass < 6; pass++) {
        now += 3_600_000;
        await ticks(1);
        assert.notEqual(service.getCard(id).columnId, 'done', id);
      }
      assert.match(prompts[1] ?? '', /that no turn has read[^]*REPLY-ONE/, id);
      await workOff(id);
    }
  });

  it('keeps every child result that arrives while a turn reads many replies', async () => {
    for (let replies of [8, 9, 10, 11, 12, 13]) {
      let id = `replies-${replies}`;
      createWorkingService();
      await plantForReply(id, 'ready', false);
      let free = fillBoard();
      for (let index = 1; index <= replies; index++) reply(id, `REPLY-${index}.`);
      free();
      await ticks(2);
      assert.equal(prompts.length, 1, id);
      let { metadata } = service.getCard(id);
      let returns = metadata.returns;
      for (let index = 1; index <= 4; index++) {
        returns = coalesceReturnEvents(returns, normalizeWorkflowReturnEvent({
          kind: 'completed',
          detail: `CHILD-RESULT-${index}.`,
          correlationId: `child-${index}`,
          eventId: `child-${index}`,
        }, { routed: true }));
      }
      sg.merge(`workflowCards/${id}`, { metadata: { ...metadata, returns } }, 'test:children');
      endTurns(id);
      await ticks(3);
      for (let index = 1; index <= 4; index++) assert.equal(count(prompts[1] ?? '', `CHILD-RESULT-${index}.`) > 0, true, `${id}: ${index}`);
      await workOff(id);
    }
  });

  it('limits the inbox to twelve entries besides the replies that a turn has yet to read or may still lose', () => {
    let event = (eventId, extra = {}) => ({
      ...normalizeWorkflowReturnEvent({
        kind: 'discovered',
        correlationId: eventId,
        eventId,
      }),
      ...extra,
    });
    for (let extra of [{}, { readAt: 1, readBy: 'run-1' }]) {
      let returns = Array.from({ length: 12 }, (_, index) => event(`reply-${index}`, {
        payload: { commentId: `comment-${index}` },
        ...extra,
      }));
      for (let index = 0; index < 300; index++) returns = coalesceReturnEvents(returns, event(`child-${index}`));
      assert.equal(returns.length, 24);
      assert.equal(returns.at(-1).eventId, 'child-299');
    }
  });

  it('keeps a reply in a full inbox until the turn that read it has ended', async () => {
    createWorkingService();
    await decideInOrchestrateColumn('full');
    reply('full', 'REPLY-ONE');
    await ticks(2);
    let { metadata } = service.getCard('full');
    let returns = metadata.returns;
    for (let index = 0; index < 14; index++) {
      returns = coalesceReturnEvents(returns, normalizeWorkflowReturnEvent({
        kind: 'discovered',
        correlationId: `child-${index}`,
        eventId: `child-${index}`,
      }));
    }
    sg.merge('workflowCards/full', { metadata: { ...metadata, returns } }, 'test:children');
    endTurns('full', 'error');
    let next = await nextWorkTurn('full', { replyDuringDiagnosis: true });
    assert.equal(count(next, 'REPLY-ONE'), 1);
  });

  it('gives a reply again after a dead turn in the audit column, decided or not', async () => {
    for (let decided of [true, false]) {
      let id = decided ? 'decided-audit' : 'open-audit';
      createWorkingService();
      await plantAuditedCard(id);
      await drive();
      sg.merge(`workflowCards/${id}`, { metadata: { ...service.getCard(id).metadata, returns: [] } }, 'test:read');
      if (decided) assert.equal((await service.commitCardForCard({ cardId: id, decision: 'no_commit', reason: 'docs only' }, {})).ok, true);
      reply(id, 'REPLY-ONE');
      await ticks(2);
      assert.equal(prompts.length, 1, id);
      endTurns(id, 'error');
      let next = await nextWorkTurn(id);
      assert.equal(service.getCard(id).columnId, 'quality-audit', id);
      assert.equal(count(next, 'REPLY-ONE'), 1, id);
      await workOff(id);
      assert.equal(service.getCard(id).columnId, decided ? 'done' : 'quality-audit', id);
    }
  });

  it('stops visibly when every turn for a reply dies or none starts', async () => {
    for (let ends of ['dies', 'never starts', 'does either in turn']) {
      let id = ends.replaceAll(' ', '-');
      createWorkingService();
      await decideInOrchestrateColumn(id);
      let start = delegate;
      let attempts = 0;
      if (ends !== 'dies') {
        delegate = () => {
          if (++attempts % 2 && ends !== 'never starts') return start();
          throw new Error('Unknown resource group.');
        };
      }
      reply(id, 'REPLY-ONE');
      for (let pass = 0; pass < 40; pass++) {
        now += 3_600_000;
        await ticks(1);
        endTurns(id, 'error');
      }
      assert.ok(prompts.length <= 7, `${ends}: ${prompts.length} turns`);
      let stop = service.getCard(id).metadata.orchestratorBlock;
      assert.equal(stop?.cause, ends === 'never starts' ? 'reengagement_cap' : 'run_recovery', ends);
      if (ends === 'dies') {
        assert.equal(prompts.length, 2);
        assert.equal(runsOf(id).filter(run => run.diagnostic).length, 1);
        assert.match(stop.detail, /MAIN failed/);
      }
      if (ends === 'never starts') {
        assert.equal(attempts, 12, 'the orchestrator, then MAIN');
        assert.match(service.getCard(id).metadata.orchestratorBlock.detail, /Unknown resource group\./);
      }
      // No card is above it: the owner is asked, and the answer takes it back.
      assert.equal(service.getCard(id).columnId, 'needs-decision');
      assert.equal(service.getCard(id).metadata.escalation.kind, 'needs_human');

      delegate = start;
      prompts.length = 0;
      reply(id, 'REPLY-TWO');
      await workOff(id);
      assert.equal(prompts.length, 1, ends);
      assert.match(prompts[0], /REPLY-ONE[^]*REPLY-TWO/);
      assert.equal(service.getCard(id).columnId, 'done');
    }
  });

  it('starts another turn after the owner stopped one only for a new reply, and none for a run without a record', async () => {
    createWorkingService();
    await decideInOrchestrateColumn('stopped');
    reply('stopped', 'REPLY-ONE');
    await ticks(2);
    await service.controlWorkItem({ cardId: 'stopped', action: 'stop' });
    for (let pass = 0; pass < 5; pass++) await workOff('stopped');
    assert.equal(prompts.length, 1);
    assert.notEqual(service.getCard('stopped').columnId, 'done');
    reply('stopped', 'REPLY-TWO');
    for (let pass = 0; pass < 5; pass++) await workOff('stopped');
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /REPLY-ONE[^]*REPLY-TWO/);
    assert.equal(service.getCard('stopped').columnId, 'done');

    createWorkingService();
    let wtPath = await decideInOrchestrateColumn('forgotten');
    fs.writeFileSync(path.join(wtPath, 'late.js'), 'export let late = true;\n');
    reply('forgotten', 'REPLY-ONE');
    await workOff('forgotten');
    sg.commit(runsOf('forgotten').filter(run => run.id !== 'run-forgotten')
      .map(run => ({ op: 'delete', path: `workflowRuns/${run.id}` })), 'test:forgotten');
    fs.rmSync(path.join(wtPath, 'late.js'));
    prompts.length = 0;
    reply('forgotten', 'REPLY-TWO');
    await workOff('forgotten');
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], /REPLY-ONE/);
    assert.equal(service.getCard('forgotten').columnId, 'done');
  });

  it('neither repeats nor waits for a reply its running turn has taken', async () => {
    createWorkingService();
    await decideInOrchestrateColumn('live');
    reply('live', 'REPLY-ONE');
    await ticks(2);
    wakes = [];
    reply('live', 'REPLY-TWO');
    await ticks(2);
    assert.equal(wakes.length, 1);
    assert.equal(count(wakes[0], 'REPLY-TWO'), 1);
    assert.doesNotMatch(wakes[0], /REPLY-ONE/);
    await workOff('live');
    assert.equal(prompts.length, 1);
    assert.equal(service.getCard('live').columnId, 'done');
  });

  it('shows every one of many or long replies, cut only with a note', async () => {
    createWorkingService();
    let wtPath = await decideInOrchestrateColumn('many');
    fs.writeFileSync(path.join(wtPath, 'late.js'), 'export let late = true;\n');
    await workOff('many');
    let before = runsOf('many').length;
    let free = fillBoard();
    let comments = [];
    for (let index = 1; index <= 35; index++) {
      comments.push(reply('many', `REPLY-${index}. ${'x'.repeat(index === 35 ? 9_000 : 3_000)}`).comment.id);
      if (index % 5 === 0) await ticks(1);
    }
    assert.equal(service.getCard('many').metadata.returns.filter(item => item.payload?.commentId).length, 35, 'no unread reply leaves the inbox');
    free();
    prompts.length = 0;
    await workOff('many');
    assertOneTurn('many', before, comments.slice(0, 5), 'the oldest are named');
    for (let index = 6; index <= 35; index++) assert.equal(count(prompts[0], `REPLY-${index}.`), 1, `reply ${index}`);
    assert.match(prompts[0], new RegExp(`Cut: 8000 of 9\\d+ characters\\. Read comment ${comments.at(-1)} `));
    let board = await handleWorkflowBoardTool(null, 'workflow_board', {
      action: 'get_board',
      projectId: 'agent-portal',
      cardId: 'many',
    }, 'mcp', {
      workflowService: service,
      context: {},
    });
    assert.ok(board.content[0].text.includes('x'.repeat(9_000)), 'the named call shows the full text');
    assert.ok(prompts[0].length < 60_000, `${prompts[0].length} characters`);
    reply('many', 'The next one.');
    await workOff('many');
    reply('many', 'The last one.');
    assert.ok(service.getCard('many').metadata.returns.length <= 14, 'beside the limit stay the new reply and the one of the last turn');
  });

  it('closes a decided card in the orchestrate column without another orchestrator turn', async () => {
    createService();
    await decideInOrchestrateColumn('decided');

    assert.equal(await turnsOfDrive('decided'), 0, 'a valid decision needs no further turn');
    assert.equal(service.getCard('decided').columnId, 'done');
    assert.equal(checksOf('decided').audit.status, 'passed', 'the audit evidence is kept');
  });

  it('closes a decided card whose lost turn was left to resume', async () => {
    createService();
    await decideInOrchestrateColumn('interrupted');
    sg.commit([{ op: 'merge', path: 'workflowCards/interrupted', value: { recoveryFlags: ['needs_resume'] } }], 'test:lost');

    assert.equal(await turnsOfDrive('interrupted'), 0, 'the decision was the end of the turn');
    let card = service.getCard('interrupted');
    assert.equal(card.columnId, 'done');
    assert.deepEqual(card.recoveryFlags, []);
  });

  it('does not leave a decided card alone that the release tail cannot take', async () => {
    createService();
    await decideInOrchestrateColumn('recovering');
    sg.commit([{ op: 'merge', path: 'workflowCards/recovering', value: { recoveryFlags: ['recovering'] } }], 'test:lost');

    assert.equal(await turnsOfDrive('recovering'), 1);
  });

  it('asks for a new audit when the base changes a file of the audited card, not for other work', async () => {
    createService();
    let wtPath = await plantAuditedCard('based');
    let baseCheckout = path.join(tmpDir, 'base-checkout');
    gitIn(wtPath, ['worktree', 'add', '-q', baseCheckout, 'main']);
    let commitOnBase = file => {
      fs.writeFileSync(path.join(baseCheckout, file), 'from the base\n');
      gitIn(baseCheckout, ['add', file]);
      gitIn(baseCheckout, ['commit', '-q', '-m', 'test: base work']);
    };
    let card = service.getCard('based');
    let worktree = {
      ...card.metadata.worktree,
      repoRoot: baseCheckout,
    };
    fs.writeFileSync(path.join(wtPath, 'change.js'), 'audited\n');
    sg.commit([{ op: 'set', path: 'workflowCards/based', value: { ...card, metadata: { ...card.metadata, worktree } } }], 'test:repo');
    plantBoardPass('based', await contentRevisionOf('based'));
    await drive();
    commitOnBase('other.js');
    let decide = () => service.commitCardForCard({
      cardId: 'based',
      decision: 'no_commit',
      reason: 'kept as a file',
    }, {});
    commitOnBase('change.js');
    let refused = await decide();
    assert.equal(refused.error, 'audit_required');
    gitIn(baseCheckout, ['reset', '-q', '--hard', 'HEAD~1']);
    let decided = await decide();
    assert.equal(decided.ok, true, decided.reason);
    commitOnBase('change.js');
    await drive();
    assert.notEqual(service.getCard('based').columnId, 'done');
  });

  it('keeps the audit when the base takes the untracked file of the card, or a submodule pin the card has too', async () => {
    createService();
    let wtPath = await plantAuditedCard('taken');
    let pinned = path.join(tmpDir, 'pinned');
    initRepo(pinned);
    let pins = [headOf(pinned)];
    for (let name of ['second', 'third']) {
      gitIn(pinned, ['commit', '-q', '--allow-empty', '-m', name]);
      pins.push(headOf(pinned));
    }
    let base = path.join(tmpDir, 'base-checkout');
    gitIn(wtPath, ['worktree', 'add', '-q', base, 'main']);
    let pinOnBase = sha => {
      gitIn(base, ['update-index', '--add', '--cacheinfo', `160000,${sha},vendor`]);
      gitIn(base, ['commit', '-q', '-m', 'test: pin']);
      return headOf(base);
    };
    let baseSha = pinOnBase(pins[0]);
    gitIn(wtPath, ['reset', '-q', '--hard', baseSha]);
    fs.rmSync(path.join(wtPath, 'vendor'), { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', pinned, path.join(wtPath, 'vendor')]);
    let useOnCard = sha => gitIn(path.join(wtPath, 'vendor'), ['checkout', '-q', sha]);
    useOnCard(pins[1]);
    fs.writeFileSync(path.join(wtPath, 'added.js'), 'audited\n');
    let revision = () => workingContentRevision(wtPath, baseSha, headOf(base));
    let audited = await revision();

    fs.writeFileSync(path.join(base, 'added.js'), 'audited\n');
    gitIn(base, ['add', 'added.js']);
    gitIn(base, ['commit', '-q', '-m', 'test: the same file']);
    assert.equal(await revision(), audited, 'identical bytes are no drift');
    fs.writeFileSync(path.join(base, 'added.js'), 'other\n');
    gitIn(base, ['commit', '-q', '-am', 'test: other bytes']);
    assert.notEqual(await revision(), audited);
    gitIn(base, ['reset', '-q', '--hard', 'HEAD~1']);

    pinOnBase(pins[1]);
    assert.equal(await revision(), audited, 'the base took the pin of the card');
    pinOnBase(pins[2]);
    assert.notEqual(await revision(), audited, 'the base moved the pin elsewhere');
    useOnCard(pins[0]);
    let unpinned = await revision();
    gitIn(base, ['reset', '-q', '--hard', 'HEAD~1']);
    assert.equal(await revision(), unpinned, 'a pin the card does not change is other work');
  });

  it('compares the kind of an untracked file with the base, not only its bytes', async () => {
    createService();
    let wtPath = await plantAuditedCard('kinds');
    let baseSha = headOf(wtPath);
    let base = path.join(tmpDir, 'base-checkout');
    gitIn(wtPath, ['worktree', 'add', '-q', base, 'main']);
    let entries = {
      script: dir => fs.writeFileSync(path.join(dir, 'entry'), 'target', { mode: 0o755 }),
      file: dir => fs.writeFileSync(path.join(dir, 'entry'), 'target', { mode: 0o644 }),
      link: dir => fs.symlinkSync('target', path.join(dir, 'entry')),
    };
    for (let [own, writeOwn] of Object.entries(entries)) {
      writeOwn(wtPath);
      let audited = await workingContentRevision(wtPath, baseSha, baseSha);
      for (let [other, writeOther] of Object.entries(entries)) {
        writeOther(base);
        gitIn(base, ['add', 'entry']);
        gitIn(base, ['commit', '-q', '-m', 'test: entry']);
        let revision = await workingContentRevision(wtPath, baseSha, headOf(base));
        assert.equal(revision === audited, own === other, `${own} on the card, ${other} on the base`);
        gitIn(base, ['reset', '-q', '--hard', baseSha]);
      }
      fs.rmSync(path.join(wtPath, 'entry'));
    }
  });

  it('gives a decided card back to the orchestrator once its artifact changed', async () => {
    createService();
    let wtPath = await decideInOrchestrateColumn('drifted');
    fs.writeFileSync(path.join(wtPath, 'late.txt'), 'changed after the decision\n');

    assert.equal(await turnsOfDrive('drifted'), 1);
    assert.notEqual(service.getCard('drifted').columnId, 'done');
  });

  it('a tracker revision after the orchestrator decided reopens the card without the stale decision closing it', async () => {
    createService();
    await plantAuditedCard('revised');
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
    await plantAuditedCard('held');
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
    await plantAuditedCard('plain');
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
    await plantAuditedCard('reported');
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
    assert.equal(commitAuditOf(card, boardOlder, [], 'r'), owner);
    assert.equal(commitAuditOf(card, boardNewer, [], 'r').source, 'board');
    assert.equal(commitAuditOf(card, boardNewer, [], 'r').at, 200);
  });

  it('the owner audit of another revision does not stand in for a board PASS of the revision', () => {
    let card = { metadata: { independentAudit: { status: 'approved', artifactRevision: 'owner-rev', completedAt: 300 } } };
    let checks = { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: 'r', at: 200 } };
    assert.equal(commitAuditOf(card, checks, [], 'r').source, 'board');
    assert.equal(commitAuditOf(card, checks, [], 'owner-rev').artifactRevision, 'owner-rev');
  });
});
