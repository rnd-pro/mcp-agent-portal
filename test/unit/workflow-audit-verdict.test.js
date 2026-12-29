import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { boardProgress } from '../../src/node/tracker-queue/board-progress.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { workingContentRevision, workingRevision } from '../../src/node/project-graph/technical-context.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { recoveryFinal } from '../../src/node/orchestration/run-recovery.js';
import { ANSWER_TURN_SEPARATOR } from '../../src/node/run-answer-turns.js';
import { auditVerdict } from '../../src/node/workflow-run-markers.js';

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

  function createService(mode = 'autonomous', ahead = 1) {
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
        branchAheadOfBase: async () => ({ ok: true, count: ahead }),
      },
      probeReleaseGate: () => ({ available: true, hasDiff: false, hygiene: true }),
    });
    service.updateWorkflowBoard({ mode, automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' });
  }

  async function createTestCard(id, origin) {
    if (origin === 'tracker') {
      let dispatcher = createBoardDispatcher({
        service, sourceId: 'memory:reports', autoRun: { statuses: ['New'], columnId: 'backlog', codeField: 'Repo' },
      });
      await dispatcher.start({
        taskId: 'report', title: 'Explain the verification failure', description: 'Return a report.',
        status: 'In progress', claimedStatus: 'New', fields: { Repo: '' },
      });
      return;
    }
    if (origin === 'child') {
      service.createOrUpdateCard({ id: 'parent', title: 'Verify the integration', columnId: 'in-progress' });
      await service.decomposeWorkItem({
        cardId: 'parent', childColumnId: 'backlog',
        childItems: [{ id, title: 'Investigate the failure', body: 'Report only.', metadata: { deliverable: 'result' } }],
      });
      return;
    }
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      ...(origin === 'research' ? { kind: 'research', metadata: { deliverable: 'result' } } : {}),
      actor: 'test',
    });
  }

  async function plantAuditedCard(id, runFinalText, origin) {
    await createTestCard(id, origin);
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

  async function armedRun(id, { answer = 'COMPLETION_PROOF: PASS', producer = false, stale = false, forbidden = false, pending = false, report = false } = {}) {
    createService('armed');
    let dir = await plantAuditedCard(id, answer, report);
    let file = forbidden ? 'scratch.log' : 'result.js';
    fs.writeFileSync(path.join(dir, file), 'export default true;\n');
    execFileSync('git', ['add', '--', file], { cwd: dir });
    let deliver = () => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-q', '-m', 'feat: deliver result'], { cwd: dir });
    if (!pending) deliver();
    let card = service.getCard(id);
    let run = sg.get(`workflowRuns/run-${id}`);
    if (report) fs.writeFileSync(path.join(dir, 'unrelated.js'), 'already present');
    let commit = pending || report ? null : headOf(dir);
    let artifactRevision = report ? (await workingRevision(dir)).key
      : pending ? await workingContentRevision(dir, headOf(dir)) : commit;
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: {
        ...card, cwd: dir, metadata: {
          ...card.metadata, worktree: pending ? { ...card.metadata.worktree, branch: 'main' } : null, executedBy: ['daemon'],
          implementedByAgents: [producer ? 'code-reviewer' : 'backend-engineer'],
        },
      } },
      { op: 'set', path: `workflowRuns/run-${id}`, value: {
        ...run, status: 'running', completedAt: null,
        workingDir: dir, roleRouting: { stage: 'audit', agent: run.leaseOwner, source: 'orchestrator' },
        auditRevision: { artifactRevision, commit, scopeRevision: stale ? 'prior' : scopeRevision(card), resultOnly: Boolean(report) },
      } },
    ], 'test:armed-run');
    let task = { id: `task-${id}`, status: 'done', updatedAt: 970, ...recoveryFinal({ response: answer }, `task-${id}`) };
    let reconcile = () => service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map([[task.id, task]]));
    return { dir, commit, reconcile, task, deliver, artifactRevision };
  }

  it('preserves autonomous delivery of an unchanged worktree with its own result receipt', async () => {
    createService('autonomous', 0);
    let id = 'unchanged';
    await plantAuditedCard(id, 'COMPLETION_PROOF: PASS');
    let run = sg.get(`workflowRuns/run-${id}`);
    sg.set(`workflowRuns/${run.id}`, { ...run, leaseOwner: 'external-reviewer' }, 'test:review');
    await drive();
    let card = service.getCard(id);
    assert.equal(card.metadata.resultAudit?.runId, run.id);
    assert.equal(card.metadata.commitDecisionPending?.resultOnly, undefined);
    let decision = await service.completeCard({ cardId: id, reason: 'No changes.' });
    assert.equal(decision.commitDecision?.decision, 'no_commit', JSON.stringify(decision));
    await drive();
    assert.equal(service.getCard(id).columnId, 'done');
  });

  for (let origin of ['tracker', 'child', 'research']) {
    it('hands the armed report to the orchestrator once from ' + origin, async () => {
      let id = origin === 'tracker' ? 'tracker-report' : 'report';
      let legacy = origin === 'research';
      let { dir, reconcile, artifactRevision } = await armedRun(id, { report: origin });
      await reconcile();
      let card = service.getCard(id);
      let metadata = { ...card.metadata };
      assert.equal(metadata.deliverable, 'result');
      if (legacy) {
        metadata.orchestratorBlock = { cause: 'undecided', code: 'missing_decision' };
        metadata.returns = metadata.returns.map(item => ({ ...item, consumedAt: now++ }));
      }
      let worker = {
        id: 'report-worker', cardId: id, boardId: card.boardId, workingDir: dir, status: 'completed', startedAt: 700, completedAt: 800,
        roleRouting: { stage: 'execute' }, leaseOwner: 'backend-engineer', technicalContext: { revision: artifactRevision },
      };
      sg.commit([
        { op: 'set', path: 'workflowRuns/report-worker', value: worker },
        { op: 'set', path: `workflowCards/${id}`, value: {
          ...card, columnId: legacy ? 'commit-publish' : 'quality-audit', metadata,
        } },
      ], 'test:report');
      let tick = () => service.reconcileWorkflowRuntimeTasks({ boardId: card.boardId }, new Map(), { drive: true });
      let current = () => service.getCard(id);
      let args = { cardId: id, reason: 'Reviewed analysis delivered.' };
      let drift = path.join(dir, 'later.js');
      fs.writeFileSync(drift, 'changed');
      await tick();
      assert.ok(!current().metadata.commitDecisionPending);
      fs.unlinkSync(drift);
      if (origin === 'child') {
        let audit = sg.get(`workflowRuns/run-${id}`);
        sg.set(`workflowRuns/${audit.id}`, { ...audit, auditRevision: { ...audit.auditRevision, resultOnly: false } }, 'test:code-audit');
        await tick();
        assert.ok(!current().metadata.commitDecisionPending);
        sg.set(`workflowRuns/${audit.id}`, audit, 'test:report-audit');
        let prior = {
          ...worker, id: 'prior', status: 'error', readOnly: true, startedAt: 400, completedAt: 600,
          readOnlyCheck: { cwd: dir, before: artifactRevision, after: artifactRevision, changed: false },
        };
        for (let invalid of [
          { readOnlyCheck: null },
          { readOnlyCheck: { ...prior.readOnlyCheck, changed: true } },
          { completedAt: 710 },
          { startedAt: 810, completedAt: 820 },
        ]) {
          sg.commit([{ op: 'set', path: 'workflowRuns/prior', value: { ...prior, ...invalid } }], 'test:unsafe-retry');
          await tick();
          assert.ok(!current().metadata.commitDecisionPending, JSON.stringify(invalid));
        }
        sg.commit([{ op: 'set', path: 'workflowRuns/prior', value: prior }], 'test:verified-retry');
      }
      await tick();
      let pending = current().metadata.commitDecisionPending;
      assert.equal(pending?.resultOnly, true, JSON.stringify(current().metadata));
      assert.equal((await service.commitCardForCard(args)).error, 'result_only');
      assert.equal((await service.reviewCardCommitForCard(args)).error, 'result_only');
      createService('armed');
      await tick();
      assert.deepEqual(current().metadata.commitDecisionPending, pending);
      assert.equal(current().metadata.returns.filter(event => !event.consumedAt).length, 1);
      assert.deepEqual(Object.keys(sg.get(`workflowChecks/${id}`).checks), ['audit']);
      service.updateWorkflowBoard({ patch: { mode: 'paused' }, reason: 'Hold.' });
      await tick();
      assert.notEqual(current().columnId, 'done');
      service.updateWorkflowBoard({ patch: { mode: 'armed' }, reason: 'Resume.' });
      let wake = () => service.reconcileWorkflowEscalations({ boardId: card.boardId, delegate: false });
      let cas = sg.commitCAS.bind(sg);
      let beforeQueue;
      sg.commitCAS = (key, expected, ops, ...rest) => {
        if (ops.some(op => op.path.startsWith('workflowQueueEntries/') && op.op === 'set') && !beforeQueue) {
          beforeQueue = current();
          return { ok: false, conflict: true };
        }
        return cas(key, expected, ops, ...rest);
      };
      await wake();
      sg.commitCAS = cas;
      assert.ok(beforeQueue?.metadata.returns.some(event => !event.consumedAt));
      createService('armed');
      let woken = await wake();
      assert.equal(woken.reengaged.length, 1, JSON.stringify(woken));
      assert.equal((await wake()).reengaged.length, 0);
      let turn = Object.values(sg.get('workflowRuns')).find(run => run.launch?.trigger === 'return');
      assert.equal(turn.roleRouting.stage, 'orchestrate');
      if (origin === 'tracker') {
        let pendingCard = current();
        for (let changes of [
          { metadata: { ...pendingCard.metadata, deliverable: 'code' } },
          { files: ['src/example.js'] },
        ]) {
          sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: { ...pendingCard, ...changes } }], 'test:changed-scope');
          let result = await service.completeCard(args, { principal: agentPrincipal({ slug: 'orchestrator' }) });
          assert.equal(result.error, 'audit_required');
        }
        sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: pendingCard }], 'test:unchanged-scope');
      }
      let decision = await service.completeCard(args, { principal: agentPrincipal({ slug: 'orchestrator' }) });
      assert.equal(decision.commitDecision?.decision, 'no_commit', JSON.stringify(decision));
      assert.equal((await service.commitCardForCard(args)).error, 'result_only');
      sg.commit([
        { op: 'set', path: `workflowRuns/${turn.id}`, value: { ...turn, status: 'completed', completedAt: now++ } },
        { op: 'delete', path: `workflowLeases/${id}` },
      ], 'test:turn-completed');
      await tick();
      assert.equal(current().columnId, 'done');
      assert.equal((await service.completeCard(args)).idempotent, true);
    });
  }

  it('registers one current armed review, returns it and waits for explicit transitions across restart', async () => {
    let id = 'armed-review';
    let { dir, commit, reconcile } = await armedRun(id);
    await reconcile();
    let audit = auditOf(id);
    assert.equal(audit?.status, 'passed');
    assert.equal(audit.signedBy, 'code-reviewer');
    assert.equal(audit.commit, commit);
    assert.equal(audit.runId, `run-${id}`);
    assert.equal(service.getCard(id).columnId, 'quality-audit');
    let returns = () => service.getCard(id).metadata.returns.filter(item => item.routed);
    assert.equal(returns().length, 1);
    createService('armed');
    await reconcile();
    assert.deepEqual(auditOf(id), audit);
    assert.equal(returns().length, 1);
    let move = toColumnId => service.requestWorkflowTransition({ cardId: id, toColumnId, reason: 'Deliver reviewed work.' });
    assert.equal((await move('commit-publish')).status, 'accepted');
    sg.commit([{ op: 'set', path: 'workflowRuns/publish', value: {
      id: 'publish', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id, leaseOwner: 'release-manager',
      roleRouting: { stage: 'publish' }, status: 'completed', startedAt: 1200, completedAt: 1400,
    } }], 'test:publish');
    fs.writeFileSync(path.join(dir, 'later.js'), 'changed');
    assert.equal((await move('done')).status, 'blocked');
    fs.unlinkSync(path.join(dir, 'later.js'));
    assert.equal((await move('done')).status, 'accepted');
    assert.equal(service.getCard(id).columnId, 'done');
  });

  for (let when of ['before', 'after', 'after drift']) {
    it(`hands one armed review to the orchestrator with checkout assigned ${when} review`, () => deliverLinked(when));
  }

  it('returns an unfinished armed delivery to the project orchestrator once across restart', () =>
    deliverLinked('before', 'correct'));

  it('does not repeat the delivery wake for the same commit and another malformed call', () =>
    deliverLinked('after', 'repeat'));

  it('returns a new publish step without claiming a commit or asking the owner', () =>
    deliverLinked('before', 'stage'));

  async function deliverLinked(when, recovery = null) {
    let cardId = 'linked-versions';
    let root = path.join(fs.realpathSync(tmpDir), 'project');
    let dir = path.join(fs.realpathSync(tmpDir), 'versions');
    initRepo(root);
    let base = headOf(root);
    let git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('worktree', 'add', '-q', '-b', 'feat/versions', dir);
    sg.set('projects/agent-portal', { id: 'agent-portal', path: root }, 'test:project');
    let owner = humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' });
    let prompts = [];
    let proxyManager = {
      portalMcpUrl: 'http://127.0.0.1:1234/mcp',
      requestFromChild: async (_server, _method, payload) => {
        if (payload.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
        prompts.push(payload.arguments.prompt);
        return { taskId: `task-delivery-${prompts.length}`, content: [{ type: 'text', text: 'ok' }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    };
    // Use the real commit and release checks on both sides of the service restart.
    let open = () => createWorkflowBoardService({
      stateGraph: sg, projectRoot: tmpDir, defaultPrincipal: owner,
      proxyManager: recovery ? proxyManager : undefined,
      now: () => now++, makeId: prefix => `${prefix}-${++idSeq}`,
    });
    service = open();
    service.updateWorkflowBoard({ mode: 'armed' });
    await createTestCard(cardId);
    let files = ['result.js'];
    let assign = () => service.updateWorkItem({ cardId, patch: { cwd: dir, files } }, { principal: owner });
    if (when === 'before') await assign();
    let current = () => service.getCard(cardId);
    let card = current();
    assert.ok(!card.metadata.worktree);
    fs.writeFileSync(path.join(dir, files[0]), 'export default true;\n');
    let revision = await workingRevision(dir);
    assert.equal(revision.dirty, true);
    let taskId = 'task-linked-review';
    let runId = 'run-linked-review';
    sg.commit([
      { op: 'set', path: `workflowCards/${cardId}`, value: {
        ...card, cwd: dir, columnId: 'quality-audit', metadata: { ...card.metadata, implementedByAgents: ['backend-engineer'] },
      } },
      { op: 'set', path: `workflowRuns/${runId}`, value: {
        schema: 'workflow-run/v1', id: runId, boardId: card.boardId, cardId, status: 'running',
        taskIds: [taskId], startedAt: 900, updatedAt: 950, workingDir: dir, leaseOwner: 'code-reviewer',
        roleRouting: { stage: 'audit', agent: 'code-reviewer', source: 'orchestrator' },
        auditRevision: { artifactRevision: revision.key, scopeRevision: scopeRevision(card), commit: null },
      } },
    ], 'test:linked-review');
    let task = { id: taskId, status: 'done', updatedAt: 970, ...recoveryFinal({ response: 'COMPLETION_PROOF: PASS' }, taskId) };
    let reconcile = () => service.reconcileWorkflowRuntimeTasks({ boardId: card.boardId }, new Map([[taskId, task]]));
    await reconcile();
    let checks = () => sg.get(`workflowChecks/${cardId}`).checks;
    assert.equal(checks().audit.artifactRevision, revision.key);
    assert.equal(checks().audit.commit, null);
    assert.equal(checks().cleanDiff, undefined);
    assert.equal(checks().hygiene, undefined);
    if (when !== 'before') {
      assert.equal(current().metadata.commitDecisionPending, undefined);
      let returns = current().metadata.returns;
      if (when === 'after drift') fs.appendFileSync(path.join(dir, files[0]), '// later change\n');
      await assign();
      assert.deepEqual(current().metadata.returns, returns);
    }
    assert.equal(current().metadata.assignedCheckout?.branch, 'feat/versions');
    assert.equal(current().metadata.assignedCheckout.path, dir);
    let pending = current().metadata.commitDecisionPending;
    if (when === 'after drift') {
      assert.equal(pending, undefined);
      return;
    }
    assert.equal(pending?.runId, runId);
    assert.ok(!pending.resultOnly);
    service = open();
    await reconcile();
    assert.deepEqual(current().metadata.commitDecisionPending, pending);
    assert.equal(current().metadata.returns.filter(item => item.routed && !item.consumedAt).length, 1);
    let wake = async () => {
      await service.reconcileWorkflowEscalations({ boardId: card.boardId });
      await service.drainWorkflowQueue(card.boardId, {});
    };
    let turn = () => service.getRunsForCard(cardId).find(item => item.status === 'running');
    if (recovery) {
      await wake();
      assert.equal(prompts.length, 1);
      assert.equal(turn().roleRouting.stage, 'orchestrate');
      assert.equal(turn().stageProtocol, 'tool');
    }
    let invoke = async (action, args = {}) => {
      let context = { verifiedSlug: 'orchestrator', verifiedTaskId: turn()?.taskIds[0] };
      let response = await handleWorkflowBoardTool(null, 'workflow_board', { action, cardId, ...args }, 'mcp',
        { workflowService: service, stateGraph: sg, context });
      let payload = JSON.parse(response.content[0].text);
      return payload.result ?? payload;
    };
    if (recovery === 'stage') {
      let move = await invoke('transition', { toColumnId: 'commit-publish', reason: 'Decide the reviewed delivery.' });
      assert.equal(move.status, 'accepted', JSON.stringify(move));
      await resumeDelivery({ current, open, turn, invoke, wake, prompts, recovery });
      assert.equal(headOf(dir), base);
      assert.equal(current().metadata.commitApproval, undefined);
      assert.equal(current().metadata.commitDecision, undefined);
      return;
    }
    let review = await invoke('commit_review', {
      commitReview: { paths: files, message: { subject: 'feat(backend): report runtime versions' } },
    });
    assert.equal(review.committable, true, JSON.stringify(review));
    let committed = await invoke('commit_card');
    assert.equal(committed.ok, true, JSON.stringify(committed));
    let sha = headOf(dir);
    assert.equal(git('-C', dir, 'rev-parse', 'HEAD^'), base);
    assert.equal(headOf(root), base);
    assert.equal(git('-C', dir, 'status', '--porcelain'), '');
    if (recovery) {
      let move = await invoke('transition', { toColumnId: 'commit-publish', reason: 'Reviewed and committed.' });
      assert.equal(move.status, 'accepted', JSON.stringify(move));
      await resumeDelivery({ current, open, turn, invoke, wake, prompts, sha, recovery });
      assert.equal(headOf(dir), sha);
      if (recovery === 'repeat') return;
    }
    let finish = await invoke('complete_card', { reason: 'Verified the reviewed commit on feat/versions.' });
    assert.deepEqual(finish.commitDecision?.commits, [sha], JSON.stringify(finish));
    assert.equal(current().columnId, recovery ? 'commit-publish' : 'quality-audit');
    for (let toColumnId of recovery ? ['done'] : ['commit-publish', 'done']) {
      let move = await invoke('transition', { toColumnId, reason: 'Deliver the reviewed commit.' });
      assert.equal(move.status, 'accepted', JSON.stringify(move));
    }
    assert.equal(current().columnId, 'done');
    if (recovery) {
      await settleDelivery(turn(), 'Delivery verified.\nWORKFLOW_RESULT: completed');
      service = open();
      await wake();
      assert.equal(prompts.length, 2);
      assert.equal(current().columnId, 'done');
      assert.equal(headOf(dir), sha);
    }
    for (let check of [checks().cleanDiff, checks().hygiene]) {
      assert.equal(check.source, 'reviewed_git');
      assert.equal(check.commit, sha);
      assert.equal(check.runId, runId);
    }
  }

  async function settleDelivery(run, response) {
    let [taskId] = run.taskIds;
    let task = {
      id: taskId,
      status: 'done',
      updatedAt: now++,
      ...recoveryFinal({ response }, taskId),
    };
    await service.reconcileWorkflowRuntimeTasks({ boardId: run.boardId }, new Map([[taskId, task]]));
    assert.equal(sg.get(`workflowRuns/${run.id}`).status, 'completed');
  }

  async function resumeDelivery({ current, open, turn, invoke, wake, prompts, sha, recovery }) {
    let { boardId, id } = current();
    let pending = current().metadata.commitDecisionPending;
    let fail = async () => {
      let run = turn();
      let card = current();
      let result = await invoke('complete_card', { reason: 'Verified.', runId: run.id, commitShas: sha ? [sha] : [] });
      assert.equal(result.ok, false);
      assert.deepEqual(result.rejected, ['runId', 'commitShas']);
      assert.deepEqual(current(), card);
      await settleDelivery(run, 'Completion arguments were rejected.\nWORKFLOW_RESULT: needs_follow_up');
      assert.equal(current().metadata.orchestratorBlock, undefined);
      assert.deepEqual(current().metadata.commitDecisionPending, pending);
      assert.equal(service.cardWaiting(id)?.reason, 'commit_decision');
      assert.match(service.cardWaiting(id).nextAction, /complete_card with cardId and reason/);
      let board = service.ensureBoard(boardId);
      let column = board.columns.find(item => item.id === current().columnId);
      let { report } = boardProgress(service, current(), board, column);
      assert.equal(report.kind, 'commit_decision');
      assert.deepEqual(report.asking, []);
      assert.match(report.stage, /waiting for the orchestrator/);
    };
    await fail();
    let unread = () => current().metadata.returns.filter(item => !item.consumedAt && item.kind === 'discovered');
    assert.equal(unread().length, 1);
    let event = unread()[0];
    assert.ok(event.detail.includes(sha ?? 'entered the publish stage'));
    service = open();
    if (recovery === 'correct') await assertDeliveryHolds(current, wake, prompts);
    let advance = autoAdvance => service.updateWorkflowColumn({ columnId: current().columnId, automation: { autoAdvance } });
    advance(false);
    await wake();
    assert.equal(service.cardWaiting(id).reason, 'hold');
    assert.equal(prompts.length, 1);
    advance(true);
    await wake();
    assert.equal(prompts.length, 2);
    assert.equal(turn().roleRouting.stage, 'orchestrate');
    assert.deepEqual(turn().launch.eventIds, [event.eventId]);
    assert.equal(unread().length, 0);
    assert.match(prompts[1], sha ? /Do not repeat Git operations/ : /Use `commit_review` and `commit_card`/);
    assert.equal(current().columnId, 'commit-publish');
    if (recovery === 'repeat') {
      await fail();
      service = open();
      await wake();
      assert.equal(unread().length, 0);
      assert.equal(prompts.length, 2);
      assert.equal(current().metadata.commitDecision, undefined);
    }
  }

  async function assertDeliveryHolds(current, wake, prompts) {
    let card = current();
    let key = `workflowCards/${card.id}`;
    for (let [reason, patch] of [
      ['hold', { awaitingHuman: { stage: card.columnId, at: now } }],
      ['human', { escalation: { kind: 'needs_human', lastAt: now } }],
      ['hold', { commitDecisionPending: { ...card.metadata.commitDecisionPending, runId: 'other-review' } }],
      ['paused', { pauseReasons: ['Review paused.'] }],
    ]) {
      sg.set(key, {
        ...card,
        blockers: patch.pauseReasons ?? [],
        metadata: { ...card.metadata, ...patch },
      }, 'test:hold');
      assert.equal(service.cardWaiting(card.id)?.reason, reason);
      await wake();
      assert.equal(prompts.length, 1, reason);
      assert.deepEqual(current().metadata.returns, card.metadata.returns, reason);
      assert.equal(current().lifecycle, card.lifecycle, reason);
    }
    sg.set(key, card, 'test:resume');
  }

  it('keeps an armed review across recovery summaries but not a newer execution', async () => {
    for (let status of ['recovery_detected', 'clear', 'completed']) {
      let id = 'review-' + status;
      let { reconcile } = await armedRun(id);
      let review = sg.get(`workflowRuns/run-${id}`);
      let execution = status === 'completed';
      let otherId = execution ? 'run-newer' : `recovery-${id}`;
      sg.commit([{ op: 'set', path: `workflowRuns/${otherId}`, value: {
        ...review, id: otherId, status, startedAt: review.startedAt + 1,
        taskIds: execution ? ['task-newer'] : review.taskIds,
        leaseOwner: execution ? 'backend-engineer' : null,
        roleRouting: execution ? { stage: 'execute', agent: 'backend-engineer' } : null,
        auditRevision: null,
      } }], 'test:later-record');
      await reconcile();
      assert.equal(auditOf(id)?.runId, execution ? undefined : review.id, status);
    }
  });

  it('does not reuse a conflicted, stale or self-issued review or turn a FAIL into approval', async () => {
    for (let [id, options] of [
      ['self-review', { producer: true }],
      ['scope-changed', { stale: true }],
      ['conflict', { answer: 'COMPLETION_PROOF: PASS\nWORKFLOW_RESULT: failed' }],
      ['no-verdict', { answer: 'Finished the review.' }],
      ['declined', { answer: 'COMPLETION_PROOF: FAIL' }],
    ]) {
      let { reconcile } = await armedRun(id, options);
      await reconcile();
      assert.equal(auditOf(id)?.status, id === 'declined' ? 'failed' : undefined, id);
      assert.equal(service.getCard(id).columnId, 'quality-audit');
    }
  });

  it('uses the opening verdict of the final reviewer response on the current armed revision', async () => {
    for (let [id, answer, expected] of [
      ['heading-pass', '### Quality Audit Verdict: **PASS**\n\n## Findings\nVerified.\nWORKFLOW_RESULT: completed', 'passed'],
      ['heading-fail', '## Audit Verdict: **FAIL**\nThe version is missing.', 'failed'],
      ['heading-stale', '## Audit Verdict: PASS', undefined],
    ]) {
      let { reconcile } = await armedRun(id, { answer, stale: id === 'heading-stale' });
      await reconcile();
      assert.equal(auditOf(id)?.status, expected, id);
      assert.equal(service.getCard(id).columnId, 'quality-audit');
    }
  });

  it('does not promote a quote, a conflicting or older heading, or a failed task to a verdict', () => {
    let taskId = 'review';
    let pass = '### Quality Audit Verdict: **PASS**';
    let fail = '## Audit Verdict: FAIL';
    let separator = `\n\n${ANSWER_TURN_SEPARATOR}\n\n`;
    let final = (response, extra) => recoveryFinal({ response, ...extra }, taskId).reviewFinal;
    assert.equal(auditVerdict(pass), null, 'other consumers still require protocol markers');
    for (let text of [
      'Audit Verdict: PASS', `> ${pass}`, `    ${pass}`, `~~~md\n${pass}\n~~~`,
      `Example:\n${pass}`, `${pass} with exceptions`, '## Audit Verdict: **PASS',
      `${pass}\n${fail}`, `${pass}\nCOMPLETION_PROOF: FAIL`, `${fail}\nRELEASE_AUTH_PACKET: PASS`,
      `${pass}\nWORKFLOW_RESULT: blocked`, `${pass}\nWORKFLOW_RESULT: needs_follow_up`,
      `${pass}\nCOMPLETION_PROOF: **FAIL**`, `${pass}\nWORKFLOW_RESULT: **blocked**`, `${pass}\n~~~`,
      `COMPLETION_PROOF: PASS${separator}${fail}${separator}Closing remark.`,
      `${pass}${separator}Still investigating.`,
    ]) assert.equal(final(text), undefined, text);
    for (let failure of [{ taskId: 'other' }, { exitCode: 1 }, { cancelled: true }, { error: 'interrupted' }]) {
      assert.equal(final(pass, failure), undefined, JSON.stringify(failure));
    }
    assert.equal(final(`COMPLETION_PROOF: PASS${separator}${fail}`).verdict, 'fail');
    assert.deepEqual(final('\r\n# Audit Verdict: PASS\r\nITEM C1: FAIL - missing'), {
      taskId, verdict: 'pass', checklistFailed: true,
    });
  });

  it('carries a content review across its recorded Git handoff only', async () => {
    let id = 'approved-delivery';
    let { dir, deliver, reconcile, artifactRevision } = await armedRun(id, { pending: true });
    await reconcile();
    assert.equal(auditOf(id)?.artifactRevision, artifactRevision);
    assert.equal(auditOf(id).commit, null);
    let move = toColumnId => service.requestWorkflowTransition({ cardId: id, toColumnId, reason: 'Deliver reviewed work.' });
    assert.equal((await move('commit-publish')).status, 'accepted');
    let baseSha = headOf(dir);
    deliver();
    assert.equal((await move('done')).status, 'blocked', 'unrecorded commit');
    let card = service.getCard(id);
    let sha = headOf(dir);
    let paths = ['result.js'];
    let stagedTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).trim();
    let reviewedAt = now++;
    let basis = JSON.stringify([baseSha, stagedTree, paths, reviewedAt]);
    let approvalId = createHash('sha256').update(basis).digest('hex').slice(0, 16);
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: {
      ...card, metadata: {
        ...card.metadata, commitManifest: paths,
        commitApproval: { baseSha, stagedTree, reviewedAt, paths, committedSha: sha, artifactRevision },
        publication: { commits: [{ sha, approvalId, at: now++ }] },
      },
    } }], 'test:recorded-delivery');
    assert.equal((await move('done')).status, 'accepted');
    assert.equal(sg.get(`workflowChecks/${id}`).checks.cleanDiff.commit, sha);
  });

  it('ignores tentative tool or chat text, multiple tasks and newer refusals without a per-check timestamp', async () => {
    let pending = await armedRun('pending');
    delete pending.task.reviewFinal;
    pending.task.events = [{ type: 'tool', content: 'COMPLETION_PROOF: PASS' }];
    await pending.reconcile();
    assert.equal(auditOf('pending'), undefined);
    let mixed = await armedRun('mixed');
    let run = sg.get('workflowRuns/run-mixed');
    sg.commit([{ op: 'set', path: 'workflowRuns/run-mixed', value: { ...run, taskIds: [...run.taskIds, 'other'] } }], 'test:mixed');
    await mixed.reconcile();
    assert.equal(auditOf('mixed'), undefined);
    let later = await armedRun('refusal');
    sg.commit([{ op: 'set', path: 'workflowChecks/refusal', value: {
      cardId: 'refusal', updatedAt: 999, checks: { audit: false },
    } }], 'test:refusal');
    await later.reconcile();
    assert.equal(auditOf('refusal'), false);
  });

  it('keeps the review pending until a final result arrives during a board refresh', async () => {
    let id = 'race';
    let { task } = await armedRun(id);
    sg.set(`tasks/${task.id}`, { id: task.id, status: 'running' }, 'test');
    let refresh = settle => service.getBoardProjectionWithRuntime({ reconcileRuntime: true }, {
      proxyManager: {
        requestFromChild: async () => {
          if (settle) sg.set(`tasks/${task.id}`, task, 'test:terminal');
          let summary = { id: task.id, status: 'done', reviewFinal: { taskId: task.id, verdict: 'fail' } };
          return { content: [{ text: JSON.stringify({ tasks: [summary] }) }] };
        },
      },
    });
    await refresh(false);
    assert.equal(sg.get('workflowRuns/run-race').status, 'running');
    await refresh(true);
    assert.equal(auditOf(id)?.status, 'passed');
  });

  it('keeps an explicit checklist failure when the final answer came from the journal before chat', async () => {
    let id = 'incomplete-review';
    let { reconcile, task } = await armedRun(id);
    service.updateWorkflowBoard({ mode: 'armed', automation: { checklistLoop: { enabled: true } } }, { gatedBy: 'board.control' });
    let card = service.getCard(id);
    let checklist = { scope: scopeRevision(card), items: [{ id: 'C1', status: 'DONE', text: 'one' }] };
    sg.set(`workflowCards/${id}`, { ...card, metadata: { ...card.metadata, checklist } }, 'test');
    let run = sg.get(`workflowRuns/run-${id}`);
    sg.set(`workflowRuns/run-${id}`, { ...run, chatId: null }, 'test');
    Object.assign(task, recoveryFinal({ response: 'ITEM C1: FAIL - not covered\nCOMPLETION_PROOF: PASS' }, task.id));
    await reconcile();
    assert.equal(auditOf(id)?.status, 'failed');
  });

  it('does not replace a cancellation with a later done summary', async () => {
    let { task } = await armedRun('cancelled-review');
    sg.set(`tasks/${task.id}`, { id: task.id, status: 'cancelled' }, 'test:cancelled');
    await service.getBoardProjectionWithRuntime({ reconcileRuntime: true }, {
      proxyManager: {
        requestFromChild: async () => ({ content: [{ text: JSON.stringify({ tasks: [task] }) }] }),
      },
    });
    assert.equal(sg.get('workflowRuns/run-cancelled-review').status, 'cancelled');
    assert.equal(auditOf('cancelled-review'), undefined);
  });

  it('keeps a technical refusal separate from reviewer approval on a clean but forbidden commit', async () => {
    let id = 'bad-file';
    let { reconcile } = await armedRun(id, { forbidden: true });
    await reconcile();
    assert.equal(auditOf(id)?.status, 'passed');
    assert.equal(sg.get(`workflowChecks/${id}`).checks.hygiene, undefined);
  });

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
