import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { createWorkflowBoardRoutes } from '../../src/node/server/routes/workflow-board-routes.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { workingRevision } from '../../src/node/project-graph/technical-context.js';
import { readDirsNotice } from '../../packages/agent-pool-mcp/src/runner/read-dirs.js';

async function submit(service, body) {
  let routes = createWorkflowBoardRoutes({ workflowService: service });
  let req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = {};
  req.socket = { remoteAddress: '127.0.0.1' };
  req.method = 'POST';
  req.url = '/api/workflow-board/cards/update';
  let response;
  await routes['POST ' + req.url](req, {
    writeHead() {},
    end(data) {
      response = JSON.parse(data);
    },
  });
  return response;
}

function git(cwd, ...args) {
  return execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    ...args,
  ], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

async function assigned(t) {
  let harness = createBoardHarness();
  let { service, dir, sg, clock, board } = harness;
  t.after(async () => {
    await harness.close();
    harness.remove();
  });
  let root = path.join(fs.realpathSync(dir), 'project');
  let checkout = path.join(fs.realpathSync(dir), 'assigned');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'version.js'), 'export default 1;\n');
  git(root, 'add', 'version.js');
  git(root, 'commit', '-qm', 'test: prepare project');
  git(root, 'worktree', 'add', '-q', '-b', 'feat/versions', checkout);
  sg.set('projects/site', {
    id: 'site',
    path: root,
  });
  service.updateWorkflowBoard({ mode: 'armed' });
  let cardId = 'versions';
  harness.readyCard(cardId);
  await service.updateWorkItem({
    cardId,
    patch: {
      cwd: checkout,
      files: ['version.js'],
    },
  });
  let card = service.getCard(cardId);
  assert.equal(card.metadata.assignedCheckout.path, checkout);
  fs.writeFileSync(path.join(checkout, 'version.js'), 'export default 2;\n');
  let revision = (await workingRevision(checkout)).key;
  let run = {
    id: 'worker',
    taskIds: [],
    boardId: board.id,
    cardId,
    workingDir: checkout,
    status: 'completed',
    startedAt: clock.value++,
    completedAt: clock.value++,
    roleRouting: { stage: 'execute' },
    verification: {
      scopeRevision: scopeRevision(card),
      artifactRevision: revision,
      text: 'Cannot verify on this runner.',
    },
  };
  sg.set('workflowRuns/worker', run);
  sg.set('workflowRuns/route', {
    ...run,
    id: 'route',
    roleRouting: { stage: 'orchestrate' },
    startedAt: clock.value++,
    completedAt: clock.value++,
  });
  sg.set('workflowCards/versions/metadata/orchestratorBlock', {
    runId: 'route',
    code: 'missing_decision',
    cause: 'undecided',
  });
  let audit = {
    status: 'failed',
    signedBy: 'reviewer',
  };
  sg.set('workflowChecks/versions', {
    cardId,
    checks: {
      audit,
      formatting: true,
    },
  });
  let args = {
    boardId: board.id,
    cardId,
    projectId: 'site',
  };
  let check = {
    status: 'passed',
    runId: run.id,
    artifactRevision: revision,
    text: 'Host verified version 2.',
  };
  let body = {
    ...args,
    checks: { tests: check },
  };
  return {
    harness, args, root, checkout, run, check, body, audit,
    restart: async () => {
      await harness.close();
      harness = createBoardHarness({
        dir,
        load: true,
      });
      return harness;
    },
  };
}

async function reconcile({ service, board, pool }) {
  await service.reconcileWorkflowEscalations({ boardId: board.id }, { proxyManager: pool.proxy });
  await service.drainWorkflowQueue(board.id, {});
}

describe('host verification on the assigned worktree', () => {
  it('hands the host result to one orchestrator after restart without granting the session another directory', async t => {
    let { harness, restart, args, body, audit, checkout, root } = await assigned(t);
    let { service } = harness;
    assert.match(readDirsNotice('codex', [checkout]), /read_dirs is ignored/);
    for (let status of ['waived', ' Waiver ', 'skipped', 'complete']) {
      let refused = await submit(service, {
        ...args,
        checks: { tests: { ...body.checks.tests, status } },
      });
      assert.equal(refused.ok, false);
      assert.equal(harness.sg.get('workflowChecks/versions/checks/tests'), undefined);
      assert.equal(service.getCard(args.cardId).metadata.returns?.length ?? 0, 0);
      assert.equal(service.getCard(args.cardId).metadata.orchestratorBlock.code, 'missing_decision');
    }
    let answer = await submit(service, body);
    assert.equal(answer.ok, true, answer.error);
    assert.deepEqual(answer.checks.audit, audit);
    assert.equal(answer.checks.formatting, true);
    assert.equal(answer.card.metadata.orchestratorBlock, undefined);
    assert.equal(answer.card.metadata.returns.length, 1);
    assert.equal(answer.card.metadata.returns[0].needsResponse, false);
    let { executionEvidence } = await service.getWorkflowBoard(args);
    assert.equal(executionEvidence.assignedCheckout.branch, 'feat/versions');
    assert.equal(executionEvidence.assignedCheckout.baseSha, git(root, 'rev-parse', 'HEAD'));
    assert.equal(executionEvidence.assignedCheckout.committedSha, null);
    assert.equal(JSON.stringify(executionEvidence).includes(checkout), false);
    assert.notEqual(executionEvidence.currentArtifact, (await workingRevision(root)).key);
    assert.equal(executionEvidence.hostChecks[0].passed, true);
    let loaded = await restart();
    assert.equal((await submit(loaded.service, body)).deduped, true);
    await reconcile(loaded);
    await reconcile(loaded);
    assert.equal(loaded.pool.calls.length, 1);
    assert.equal(loaded.runOf(args.cardId).roleRouting.stage, 'orchestrate');
    let prompt = loaded.pool.calls[0].prompt;
    assert.match(prompt, /Host verified version 2/);
    assert.match(prompt, /Git in another checkout cannot establish delivery/);
    assert.equal((await submit(loaded.service, body)).deduped, true);
    let events = loaded.service.getCard(args.cardId).metadata.returns;
    assert.equal(events.length, 1);
    assert.ok(events[0].consumedAt);
    assert.deepEqual(loaded.sg.get('workflowChecks/versions/checks/audit'), audit);
  });

  it('rejects a different checkout, revision, executor or scope even when the bytes match', async t => {
    let { harness, checkout, root, args, body, run } = await assigned(t);
    let { sg, service } = harness;
    async function refused() {
      let answer = await submit(service, body);
      assert.equal(answer.ok, false);
      assert.equal(sg.get('workflowChecks/versions/hostVerification'), undefined);
      assert.equal(service.getCard(args.cardId).metadata.orchestratorBlock.code, 'missing_decision');
    }
    git(checkout, 'switch', '-qc', 'other');
    await refused();
    assert.equal((await service.getWorkflowBoard(args)).executionEvidence.currentArtifact, null);
    git(checkout, 'switch', '-q', 'feat/versions');
    sg.set('workflowRuns/worker/workingDir', root);
    await refused();
    sg.set('workflowRuns/worker/workingDir', checkout);
    sg.set('workflowCards/versions/body', 'New requirement');
    await refused();
    sg.set('workflowCards/versions/body', 'Work item.');
    fs.writeFileSync(path.join(checkout, 'version.js'), 'export default 3;\n');
    await refused();
    fs.writeFileSync(path.join(checkout, 'version.js'), 'export default 2;\n');
    sg.set('workflowRuns/later', {
      ...run,
      id: 'later',
      status: 'error',
      startedAt: harness.clock.value++,
    });
    await refused();
  });

  it('keeps a newer failure through stale callbacks, a pause and an owner decision', async t => {
    let { harness, args, body, check } = await assigned(t);
    let { service, sg } = harness;
    sg.set('workflowCards/versions/metadata/pauseReasons', ['Owner pause']);
    sg.set('workflowCards/versions/blockers', ['Owner pause']);
    let first = await submit(service, body);
    assert.equal(first.ok, true);
    let correction = {
      ...body,
      expectedVersion: first.card.version,
      checks: {
        tests: {
          ...check,
          status: 'failed',
          text: 'Version mismatch',
        },
      },
    };
    assert.equal((await submit(service, correction)).ok, true);
    assert.equal((await submit(service, body)).ok, false);
    assert.equal((await submit(service, { ...body, expectedVersion: first.card.version })).ok, false);
    let lint = await submit(service, {
      ...args,
      checks: { lint: check },
    });
    assert.equal(lint.ok, true);
    let { executionEvidence } = await service.getWorkflowBoard(args);
    assert.deepEqual(executionEvidence.hostChecks.map(item => item.passed), [false, true]);
    let more = await submit(service, {
      ...args,
      checks: {
        syntax: check,
        build: check,
        routing: check,
        preview: {
          ...check,
          status: 'failed',
          text: 'Preview failed',
        },
      },
    });
    assert.equal(more.ok, true);
    let reports = (await service.getWorkflowBoard(args)).executionEvidence.hostChecks;
    assert.equal(reports[0].additionalChecks, 1);
    assert.deepEqual(reports.filter(item => !item.passed).map(item => item.check), ['tests', 'preview']);
    await reconcile(harness);
    assert.equal(harness.pool.calls.length, 0);
    assert.deepEqual(service.getCard(args.cardId).blockers, ['Owner pause']);
    sg.set('workflowCards/versions/metadata/pauseReasons', []);
    sg.set('workflowCards/versions/blockers', []);
    sg.set('workflowCards/versions/metadata/escalation', {
      kind: 'needs_human',
      detail: 'Choose the target version',
      firstAt: harness.clock.value++,
    });
    await reconcile(harness);
    assert.equal(harness.pool.calls.length, 0);
    assert.ok(service.getCard(args.cardId).metadata.returns.every(event => !event.consumedAt));
  });
});
