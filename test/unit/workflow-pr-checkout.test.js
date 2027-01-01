import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { recoveryFinal } from '../../src/node/orchestration/run-recovery.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

it('routes the real execute and audit handoffs read-only while the project turn stays in its registered root', async t => {
  let repository = 'example/project';
  let branch = 'team/review';
  let repo = { full_name: repository };
  let { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let witness = { author: 'verifier', key: publicKey.export({ format: 'jwk' }).x };
  let grant = { document: 'project', revision: 'v1', prepare: true, witness };
  let writes = [];
  let github = {
    pull: async () => ({
      number: 4, head: { repo, ref: branch, sha: head }, base: { repo, ref: 'main', sha: base },
      merged: Boolean(writes.length), merge_commit_sha: writes.length ? 'c'.repeat(40) : null, draft: false, state: 'open', mergeable: true, mergeable_state: 'clean',
    }),
    merge: async (...args) => {
      writes.push(args);
      return { merged: true, sha: 'c'.repeat(40) };
    },
    parents: async () => [base, head],
    mainTip: async () => base,
  };
  let harness = createBoardHarness({ drive: true, gitMergeOptions: { github, ruleOf: async () => grant, history: () => [] } });
  t.after(async () => {
    await harness.close();
    harness.remove();
  });
  let { service, board, pool, clock, sg, runOf, finish } = harness;
  let root = path.join(fs.realpathSync(harness.dir), 'project');
  let checkout = path.join(path.dirname(root), 'pull');
  fs.mkdirSync(root);
  let git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  let base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-q', '-b', branch, checkout);
  fs.writeFileSync(path.join(checkout, 'example.txt'), 'content');
  git('-C', checkout, 'add', 'example.txt');
  git('-C', checkout, 'commit', '-qm', 'change');
  let head = git('-C', checkout, 'rev-parse', 'HEAD');
  sg.set('projects/site', { id: 'site', path: root });
  service.updateWorkflowBoard({ mode: 'armed' });
  let cardId = 'delivery';
  harness.readyCard(cardId);
  async function call(delivery) {
    let run = runOf(cardId);
    let name = run.roleRouting.agent;
    let taskId = run.taskIds[0];
    let context = { verifiedSlug: name, verifiedTaskId: taskId,
      freshCaller: () => ({ name, taskId, type: 'agent_run', main: false, runId: run.id }) };
    let args = { action: 'commit_card', runId: run.id, cardId, ...delivery };
    let answer = await handleWorkflowBoardTool(null, 'workflow_board', args, 'mcp', { workflowService: service, context });
    let result = JSON.parse(answer.content[0].text);
    assert.equal(result.result?.ok, true, JSON.stringify(result));
    return result.result;
  }
  let prepare = receipt => call({ gitPrepare: { number: 4, head, base, ...(receipt ? { receipt } : {}) } });
  await service.orchestrateWorkItem({ cardId, force: true });
  assert.equal((await prepare()).branch, branch);
  await finish(cardId, 'Inspect the exact revision.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
  await service.drainWorkflowQueue(board.id, {});
  let worker = pool.calls.at(-1);
  assert.equal(worker.stage, 'execute');
  assert.equal(worker.cwd, checkout);
  assert.equal(worker.read_only, true);
  async function tick() {
    await service.reconcileWorkflowEscalations({ boardId: board.id }, { proxyManager: pool.proxy });
    await service.drainWorkflowQueue(board.id, {});
  }
  await finish(cardId, 'Inspection complete.\nWORKFLOW_RESULT: completed');
  await tick();
  assert.equal(pool.calls.at(-1).stage, 'orchestrate');
  assert.equal(pool.calls.at(-1).cwd, root);
  let { receiptTarget } = await prepare();
  assert.equal(receiptTarget?.head, head);
  let suites = [{ name: 'unit', passed: 2, failed: 0, skipped: 0 }];
  let reportSha256 = createHash('sha256').update(JSON.stringify(suites)).digest('hex');
  let body = Buffer.from(JSON.stringify({
    ...receiptTarget, author: witness.author, sourceActor: 'external-qa', session: 'outside', verifiedAt: clock.value, reportSha256, suites,
  }));
  let { receiptId } = await prepare(body.toString('base64url') + '.' + sign(null, body, privateKey).toString('base64url'));
  assert.ok(receiptId);
  await finish(cardId, 'Review the verified evidence.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
  await tick();
  let review = pool.calls.at(-1);
  assert.equal(review.stage, 'audit', JSON.stringify({
    state: runOf(cardId).status, error: runOf(cardId).error, waiting: service.cardWaiting(cardId),
  }));
  assert.equal(review.cwd, checkout);
  assert.equal(review.read_only, true);
  assert.ok(review.prompt.includes(reportSha256));
  assert.equal(runOf(cardId).auditRevision.receiptId, receiptId);
  let [id] = runOf(cardId).taskIds;
  let answer = 'Reviewed the revision and signed host report.\nCOMPLETION_PROOF: PASS\nWORKFLOW_RESULT: completed';
  let tasks = new Map([[id, { id, status: 'completed', completedAt: clock.value, ...recoveryFinal({ response: answer }, id) }]]);
  await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks, { drive: true });
  await tick();
  assert.equal(sg.get('workflowChecks/delivery/checks/audit/status'), 'passed');
  assert.equal(pool.calls.at(-1).stage, 'orchestrate');
  assert.deepEqual(writes, []);
  let delivered = await call({ gitMerge: { number: 4, head, base, auditCardId: cardId } });
  assert.equal(delivered.gitMerge.status, 'merged');
  assert.deepEqual(writes, [[repository, 4, head]]);
});
