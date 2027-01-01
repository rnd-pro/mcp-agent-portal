import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { claudeRunGuard, hookResponse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { builtInModelRouting } from '../../packages/agent-pool-mcp/src/runner/model-routing.js';
import { persistTaskResult } from '../../packages/agent-pool-mcp/src/runner/result-store.js';
import { commandHash } from '../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { RightRefusal } from '../../src/node/main-rights/rights.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { projectOrchestratorKey } from '../../src/node/project-orchestrators.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { mergeIntoMainRule } from '../../src/node/team-memory/project-rule.js';
import { pinReadOnlyCheckout, settleReadOnlyChecks } from '../../src/node/workflow-read-only-check.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const LANDED = 'c'.repeat(40);
const REPO = 'example/site';
const GRANT = 'Agent Permissions · Owner · Merge into main. Mode: allowed within stated scope. Merge changes in example/site after independent audit.';

function fixture(t, { mockCommands = false, localGit = false } = {}) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-delivery-'));
  let opts = { snapshotPath: path.join(root, 'state.json'), walPath: path.join(root, 'state.wal'), chatsDir: path.join(root, 'chats') };
  let sg = new StateGraph(opts);
  t.after(() => {
    sg.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let state = {
    grants: GRANT, writes: [], merged: false,
    history: [{ commandHash: commandHash(['npm', 'test']), commit: HEAD, leaseId: 'tests', exitCode: 0, exitReason: 'success' }],
    caller: { type: 'agent_run', main: false, taskId: 'agent-task', name: 'orchestrator', runId: 'turn' },
    pull: { number: 7, state: 'open', draft: false, mergeable: true, mergeable_state: 'clean',
      head: { repo: { full_name: REPO }, sha: HEAD, ref: 'development' },
      base: { repo: { full_name: REPO }, sha: BASE, ref: 'main' } },
  };
  let memory = { open: () => ({
    paths: () => ['workspace/site/context.md'],
    documentByPath: path => ({ path, revision: 'r1', text: '## Agent Permissions\n' + state.grants }),
  }) };
  let github = {
    async pull() {
      return { ...state.pull, merged: state.merged, merge_commit_sha: state.merged ? LANDED : null };
    },
    async merge(...args) {
      state.writes.push(args);
      state.merged = true;
      return { merged: true, sha: LANDED };
    },
    async parents() { return [state.pull.base.sha, state.pull.head.sha]; },
    async mainTip() { return state.main ?? state.pull.base.sha; },
  };
  let gitMergeOptions = {
    ...(!mockCommands ? { github } : {}),
    ...(!localGit && !mockCommands ? { repository: async () => REPO, clean: async () => state.clean !== false } : {}),
    history: () => state.history,
    ruleOf: (project, repo) => mergeIntoMainRule(project, repo, { memory }),
    ...(!localGit ? { revisionOf: async () => ({ key: 'artifact', commit: HEAD, dirty: false, paths: ['src/main.js'] }) } : {}),
  };
  let create = () => createWorkflowBoardService({
    stateGraph: sg, now: () => state.clock ?? 1000, projectRoot: root, ledgerDir: root, orchestratorLeaseDir: null, gitMergeOptions,
  });
  let service = create();
  let board = service.ensureBoard();
  let boardId = board.id;
  sg.merge(`workflowBoards/${boardId}`, { mode: 'armed' });
  let projectId = 'site';
  let key = projectOrchestratorKey({ projectId, cwd: root });
  sg.set('projects/site', { id: projectId, path: root, name: projectId, teamMemoryKey: 'site' });
  let card = { id: 'delivery', boardId, projectId, title: 'Deliver', body: '', acceptanceCriteria: [], columnId: 'ready',
    metadata: { tracker: { sourceId: 'sheet', relatedCardIds: ['reviewed'] } } };
  let reviewed = { ...card, id: 'reviewed', metadata: { tracker: { sourceId: 'sheet' } } };
  sg.set('workflowCards/delivery', card);
  sg.set('workflowCards/reviewed', reviewed);
  let stageScopeRevision = createHash('sha256').update(JSON.stringify([
    card.title, card.body, [], null, projectId, null, null, null, null, null,
  ])).digest('hex');
  let role = 'orchestrator';
  sg.set('workflowRuns/turn', {
    id: 'turn', cardId: 'delivery', boardId, status: 'running', projectOrchestrator: key,
    roleRouting: { stage: 'orchestrate', agent: role }, taskIds: ['agent-task'], leaseOwner: role,
    stageProtocol: 'tool', inputRevision: null, stageScopeRevision, startedAt: 900,
  });
  sg.set('workflowLeases/delivery', { runId: 'turn', leaseOwner: role, leaseExpiresAt: 5000 });
  sg.set(`orchestratorInboxes/${key}`, { key, events: [], runId: 'turn' });
  let reviewer = board.columns.find(col => col.automation?.action === 'audit').automation.agents[0];
  let revision = { scopeRevision: scopeRevision(reviewed), artifactRevision: 'artifact', commit: HEAD };
  sg.set('workflowRuns/review', {
    id: 'review', cardId: 'reviewed', boardId, status: 'completed', startedAt: 300, completedAt: 700,
    taskIds: ['audit-task'], leaseOwner: reviewer, roleRouting: { stage: 'audit', agent: reviewer }, auditRevision: { ...revision, reviewPassedAt: 701 },
  });
  let audit = { ...revision, status: 'passed', at: 701, source: 'review_run', runId: 'review', signedBy: reviewer };
  sg.set('workflowChecks/reviewed', { cardId: 'reviewed', checks: { audit }, updatedAt: 701 });
  let context = { verifiedSlug: role, verifiedTaskId: 'agent-task', freshCaller: () => state.caller };
  let request = { action: 'commit_card', cardId: 'delivery', runId: 'turn',
    gitMerge: { number: 7, head: HEAD, base: BASE, auditCardId: 'reviewed' } };
  async function call() {
    let response = await handleWorkflowBoardTool({}, 'workflow_board', request, 'mcp', { context, workflowService: service });
    let wrapped = JSON.parse(response.content[0].text);
    return wrapped.result ?? wrapped;
  }
  function restart() {
    sg = new StateGraph(opts);
    sg.load();
    service = create();
  }
  return { state, get sg() { return sg; }, github, call, request, audit, boardId, restart, root };
}

it('a verified project turn merges an independently reviewed linked PR once, without closing any card', async t => {
  let { state, sg, call } = fixture(t);
  let result = await call();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.gitMerge.sha, LANDED);
  assert.equal((await call()).gitMerge.sha, LANDED);
  assert.deepEqual(state.writes, [[REPO, 7, HEAD]]);
  assert.equal(sg.get('workflowCards/delivery/columnId'), 'ready');
  assert.equal(sg.get('workflowCards/reviewed/metadata/gitMerges'), undefined);
});

it('accepts the matching autonomous audit on the same card and no owner waiver', async t => {
  let { state, sg, audit, call, request, boardId } = fixture(t);
  request.gitMerge.auditCardId = 'delivery';
  sg.merge(`workflowBoards/${boardId}`, { mode: 'autonomous' });
  let revision = scopeRevision(sg.get('workflowCards/delivery'));
  sg.merge('workflowRuns/review', {
    cardId: 'delivery', auditRevision: { scopeRevision: revision, artifactRevision: 'artifact', commit: HEAD, passedAt: 701 },
  });
  let check = { status: 'passed', signedBy: audit.signedBy, at: 701, artifactRevision: 'artifact', commit: HEAD };
  sg.set('workflowChecks/delivery', { cardId: 'delivery', checks: { audit: { ...check, waiver: { approver: 'person' } } } });
  assert.equal((await call()).error, 'merge_audit');
  sg.set('workflowChecks/delivery/checks/audit', check);
  assert.equal((await call()).ok, true);
  assert.equal(state.writes.length, 1);
});

it('rejects wrong actors, superseded reviews and unrelated cards even with a plausible PASS', async t => {
  let { sg, state, audit, call, boardId } = fixture(t);
  for (let [field, change] of [
    ['workflowRuns/turn/roleRouting/stage', 'execute'],
    ['workflowRuns/turn/status', 'completed'],
    ['workflowRuns/turn/diagnostic', true],
    ['workflowRuns/turn/taskIds', ['previous-task']],
    ['workflowLeases/delivery/leaseExpiresAt', 999],
    [`workflowBoards/${boardId}/mode`, 'paused'],
    ['workflowCards/reviewed/metadata/tracker/sourceId', 'other'],
    ['workflowCards/delivery/metadata/tracker/relatedCardIds', []],
    ['workflowCards/reviewed/metadata/implementedByAgents', [audit.signedBy]],
    ['workflowCards/reviewed/metadata/auditRequestedAt', 702],
    ['workflowCards/reviewed/metadata/independentAudit', { status: 'changes_requested' }],
    ['workflowCards/reviewed/title', 'changed scope'],
    ['workflowChecks/reviewed/checks/audit/status', 'failed'],
    ['workflowChecks/reviewed/checks/tests', { ok: false, commit: HEAD }],
    ['workflowRuns/review/auditRevision/commit', 'f'.repeat(40)],
    ['workflowRuns/review/auditRevision/reviewPassedAt', null],
    ['workflowRuns/review/auditRevision/resultOnly', true],
    ['workflowRuns/review/status', 'error'],
    ['workflowRuns/review/readOnlyCheck', { changed: true }],
    ['workflowRuns/newer', { id: 'newer', cardId: 'reviewed', roleRouting: { stage: 'audit' }, completedAt: 900 }],
  ]) {
    let old = sg.get(field);
    sg.set(field, change);
    let result = await call();
    assert.equal(result.ok, false, field);
    assert.notEqual(result.error, 'merge_unavailable', field);
    assert.equal(state.writes.length, 0, field);
    if (old === undefined) sg.commit([{ op: 'delete', path: field }]);
    else sg.set(field, old);
  }
  assert.equal((await call()).ok, true);
});

it('checks current project permission, repository, branch, head, base and provider protections', async t => {
  let { state, call, github } = fixture(t);
  for (let grants of [
    '', GRANT.replace(REPO, 'other/site'), GRANT.replace('allowed within stated scope', 'denied'),
    GRANT.replace('Merge changes in', 'Exclusions:'), GRANT + '\n' + GRANT.replace('allowed', 'denied'),
  ]) {
    state.grants = grants;
    assert.equal((await call()).error, 'merge_permission');
  }
  state.grants = GRANT;
  let { base, head } = state.pull;
  let pull = github.pull;
  for (let patch of [
    { number: 8 }, { base: { ...base, ref: 'release' } },
    { head: { ...head, sha: LANDED } }, { head: { ...head, repo: { full_name: 'other/site' } } },
    { draft: true }, { state: 'closed' }, { mergeable: false }, { mergeable_state: 'blocked' },
  ]) {
    github.pull = async () => ({ ...await pull(), ...patch });
    let result = await call();
    assert.ok(['merge_target', 'merge_pending'].includes(result.error), JSON.stringify(patch));
  }
  github.pull = pull;
  state.clean = false;
  assert.equal((await call()).error, 'merge_revision');
  assert.deepEqual(state.writes, []);
});

it('submits nothing after main has moved, also when GitHub still reports the old base as clean', async t => {
  let { state, call, github, sg } = fixture(t);
  state.main = LANDED;
  assert.equal((await call()).error, 'merge_base');
  assert.deepEqual(state.writes, []);
  assert.equal(sg.get('workflowCards/delivery/metadata/gitMerges'), undefined);

  state.main = null;
  let { mainTip } = github;
  github.mainTip = async () => { throw new Error('no answer'); };
  assert.equal((await call()).error, 'merge_unavailable');
  github.mainTip = async () => {
    state.caller.taskId = 'expired';
    return mainTip();
  };
  assert.equal((await call()).error, 'merge_caller');
  assert.deepEqual(state.writes, []);
});

it('takes the current main as the base when GitHub still reports an older one', async t => {
  let { state, call, github } = fixture(t);
  state.pull.base.sha = LANDED;
  state.main = BASE;
  github.parents = async () => [BASE, HEAD];
  assert.equal((await call()).ok, true);
  assert.equal(state.writes.length, 1);
});

it('rechecks authority just before writing, including pause and revocation during remote reads', async t => {
  let { state, sg, call, github } = fixture(t);
  let pull = github.pull;
  github.pull = async () => {
    state.grants = '';
    return pull();
  };
  assert.equal((await call()).error, 'merge_permission');
  state.grants = GRANT;
  github.pull = async () => {
    state.caller.taskId = 'expired';
    return pull();
  };
  assert.equal((await call()).error, 'merge_caller');
  state.caller.taskId = 'agent-task';
  github.pull = async () => {
    sg.set('workflowCards/reviewed/metadata/pauseReasons', ['Owner pause']);
    sg.set('workflowCards/reviewed/blockers', ['Owner pause']);
    return pull();
  };
  assert.equal((await call()).error, 'merge_hold');
  assert.deepEqual(state.writes, []);
});

it('one concurrent delivery, durable before the effect, then read-only recovery after a lost reply and restart', async t => {
  let { state, sg, github, call, restart } = fixture(t);
  let recorded;
  github.merge = async (...args) => {
    recorded = sg.get('workflowCards/delivery/metadata/gitMerges')?.[0];
    state.writes.push(args);
    throw new Error('reply lost');
  };
  let results = await Promise.all([call(), call()]);
  assert.ok(results.some(result => result.error === 'merge_unknown'));
  assert.equal(recorded?.status, 'submitted');
  state.history = [];
  restart();
  assert.equal((await call()).error, 'merge_unverified');
  state.merged = true;
  assert.equal((await call()).gitMerge.sha, LANDED);
  assert.equal(state.writes.length, 1);
});

it('neither a changed parent nor a refusal becomes a success or an automatic retry', async t => {
  let { state, call, github } = fixture(t);
  github.parents = async () => ['f'.repeat(40), HEAD];
  assert.equal((await call()).error, 'merge_unverified');
  assert.equal((await call()).error, 'merge_unverified');
  assert.equal(state.writes.length, 1);
  let denied = fixture(t);
  denied.github.merge = async () => {
    denied.state.writes.push('refused');
    throw new RightRefusal('github_denied', 'provider denied');
  };
  assert.equal((await denied.call()).error, 'github_denied');
  assert.equal((await denied.call()).error, 'merge_refused');
  assert.equal(denied.state.writes.length, 1);
});

it('reuses a prior armed verdict with a matching retained final and an upstream card dependency', async t => {
  let { sg, call, audit, state } = fixture(t);
  sg.set('workflowCards/delivery/metadata/tracker/relatedCardIds', []);
  sg.set('workflowCards/reviewed/dependsOn', [{ cardId: 'delivery', releaseWhen: 'card_done' }]);
  sg.set('workflowRuns/review/auditRevision/reviewPassedAt', null);
  sg.set('tasks/audit-task', {
    status: 'done', agentSlug: audit.signedBy, reviewFinal: { taskId: 'audit-task', verdict: 'fail' },
  });
  assert.equal((await call()).error, 'merge_audit');
  sg.set('tasks/audit-task/reviewFinal/verdict', 'pass');
  assert.equal((await call()).ok, true);
  assert.equal(state.writes.length, 1);
});

it('cannot borrow a report or stale assembled audit, including an independent owner-requested audit', async t => {
  let { sg, call, state, audit } = fixture(t);
  sg.set('workflowCards/reviewed/metadata/independentAudit', {
    status: 'approved', id: 'owner-review', taskId: 'independent', reviewer: 'other-reviewer', readOnly: true,
    requestedAt: 740, completedAt: 810, scopeRevision: audit.scopeRevision, commit: HEAD, artifactRevision: 'artifact',
  });
  sg.set('workflowCards/reviewed/metadata/deliverable', 'result');
  assert.equal((await call()).error, 'merge_report');
  sg.set('workflowCards/reviewed/metadata/deliverable', 'code');
  sg.set('workflowCards/reviewed/metadata/executionChildren', [{ id: 'part', createdAt: 100, projectId: 'site' }]);
  sg.set('workflowCards/part', { ...sg.get('workflowCards/reviewed'), id: 'part', columnId: 'done', parentCardId: 'reviewed',
    createdAt: 100, metadata: { enteredColumnAt: 855 } });
  sg.set('workflowChecks/part', { checks: { audit: { status: 'passed', at: 850 } } });
  assert.equal((await call()).error, 'merge_hold');
  assert.equal(state.writes.length, 0);
  sg.set('workflowCards/part/metadata/enteredColumnAt', 210);
  assert.equal((await call()).gitMerge.auditId, 'owner-review');
});

it('requires applicable checks for this revision and reuses verified host evidence without GitHub CI', async t => {
  let { sg, call, state, audit } = fixture(t);
  state.history[0].exitCode = 1;
  assert.equal((await call()).error, 'merge_checks');
  state.history = [];
  assert.equal((await call()).error, 'merge_checks');
  let binding = { cardId: 'reviewed', runId: 'build', artifactRevision: 'artifact' };
  sg.set('workflowRuns/build', { id: 'build', cardId: 'reviewed', status: 'completed', roleRouting: { stage: 'execute' },
    startedAt: 100, completedAt: 200, verification: { scopeRevision: audit.scopeRevision, artifactRevision: 'artifact' } });
  sg.set('workflowChecks/reviewed/checks/tests', { ...binding, status: 'passed' });
  assert.equal((await call()).error, 'merge_checks');
  sg.set('workflowChecks/reviewed/hostVerification', { ...binding, author: 'tester', source: 'host', checks: ['tests'] });
  sg.set('workflowChecks/reviewed/checks/tests/commit', BASE);
  assert.equal((await call()).error, 'merge_checks');
  sg.commit([{ op: 'delete', path: 'workflowChecks/reviewed/checks/tests/commit' }]);
  assert.equal((await call()).gitMerge.verification, 'build:tests');
  assert.equal(state.writes.length, 1);
});

it('can verify a retained Pool final by admission after task cleanup, never an unrelated final', async t => {
  let { sg, call, root, state } = fixture(t);
  sg.set('workflowRuns/review/auditRevision/reviewPassedAt', null);
  sg.set('workflowRuns/review/admissionId', 'admission');
  let record = { status: 'done', admissionId: 'admission', completedAt: 695, result: { response: '# Audit Verdict: PASS', exitCode: 0 } };
  persistTaskResult({ ...record, taskId: 'another' }, { dir: root });
  assert.equal((await call()).error, 'merge_audit');
  persistTaskResult({ ...record, taskId: 'audit-task' }, { dir: root });
  assert.equal((await call()).ok, true);
  assert.equal(state.writes.length, 1);
});

it('follows the guarded MCP route down to fixed Git and GitHub arguments, including shared-copy coverage', async t => {
  let { call, state, sg, root, request } = fixture(t, { mockCommands: true });
  let calls = [];
  let changed = 'src/main.js';
  let push = REPO;
  let guard = claudeRunGuard({
    stage: 'orchestrate', workItemId: request.cardId, operations: null,
    access: { enforced: false, deniedIds: [] },
  }, builtInModelRouting());
  let event = { tool_name: 'mcp__agent-portal__workflow_board', tool_input: request };
  assert.equal(hookResponse(JSON.stringify(event), JSON.stringify(guard))?.hookSpecificOutput?.permissionDecision ?? null, null);

  let mock = t.mock.method(childProcess, 'execFile', (command, args, options, done) => {
    calls.push([command, ...args]);
    if (command === 'git') {
      let output = '';
      if (args.includes('get-url')) output = 'https://github.com/' + (args.includes('--push') ? push : REPO) + '.git';
      if (args.includes('log')) output = changed + '\0';
      if (args.includes('rev-list')) output = HEAD + ' ' + BASE;
      if (args.includes('rev-parse')) output = HEAD;
      return done(null, output, '');
    }
    if (command !== 'gh') throw new Error('unexpected command');
    let result;
    if (args.includes('PUT')) {
      state.merged = true;
      result = { merged: true, sha: LANDED };
    } else if (args.at(-1) === 'repos/example/site/pulls/7') {
      result = { ...state.pull, merged: state.merged, merge_commit_sha: state.merged ? LANDED : null };
    } else if (args.at(-1) === 'repos/example/site/git/commits/' + LANDED) {
      result = { sha: LANDED, parents: [{ sha: BASE }, { sha: HEAD }] };
    } else if (args.at(-1) === 'repos/example/site/git/ref/heads/main') {
      result = { ref: 'refs/heads/main', object: { type: 'commit', sha: state.main ?? BASE } };
    }
    return done(null, JSON.stringify(result), '');
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  push = 'different/site';
  assert.equal((await call()).error, 'merge_origin');
  push = REPO;
  sg.set('workflowCards/reviewed/metadata/worktree', { path: root, repoRoot: root, shared: true });
  changed = 'foreign.js';
  assert.equal((await call()).error, 'merge_revision');
  changed = 'src/main.js';
  state.main = LANDED;
  assert.equal((await call()).error, 'merge_base');
  state.main = BASE;
  assert.equal((await call()).ok, true);
  assert.deepEqual(calls.filter(args => args.includes('PUT')), [
    ['gh', 'api', '--hostname', 'github.com', '--method', 'PUT', '-f', 'sha=' + HEAD, '-f', 'merge_method=merge', 'repos/example/site/pulls/7/merge'],
  ]);
});

function preparation(t) {
  let f = fixture(t, { localGit: true });
  let { request, state, root, sg } = f;
  let dir = path.join(root, 'repo');
  let checkout = path.join(root, 'linked');
  fs.mkdirSync(dir);
  let git = (...args) => childProcess.execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', 'https://github.com/' + REPO + '.git');
  git('commit', '--allow-empty', '-m', 'base');
  let base = git('rev-parse', 'HEAD');
  let branch = 'team/approved-change';
  git('switch', '-c', branch);
  fs.writeFileSync(path.join(dir, 'index.js'), 'export let value = 1;\n');
  git('add', 'index.js');
  git('commit', '-m', 'change');
  let head = git('rev-parse', 'HEAD');
  git('switch', 'main');
  git('worktree', 'add', checkout, branch);
  sg.set('projects/site/path', dir);
  sg.set('workflowRuns/turn/workingDir', dir);
  Object.assign(state.pull.head, { ref: branch, sha: head });
  state.pull.base.sha = base;
  state.history = [];
  let { publicKey, privateKey } = generateKeyPairSync('ed25519');
  let key = publicKey.export({ format: 'jwk' }).x;
  let prepare = '\nAgent Permissions · Owner · Prepare reviewed pull requests. Mode: allowed within stated scope. For example/site.';
  let witness = '\nAgent Permissions · Owner · Independent test witness. Mode: allowed within stated scope. example/site maintenance Ed25519:' + key + '.';
  state.grants += prepare + witness;
  delete request.gitMerge;
  request.gitPrepare = { number: 7, head, base };
  let guard = claudeRunGuard({ stage: 'orchestrate', workItemId: request.cardId, operations: null,
    access: { enforced: false, deniedIds: [] } }, builtInModelRouting());
  async function call() {
    let event = { tool_name: 'mcp__agent-portal__workflow_board', tool_input: request };
    assert.equal(hookResponse(JSON.stringify(event), JSON.stringify(guard))?.hookSpecificOutput?.permissionDecision ?? null, null);
    return f.call();
  }
  async function run(id, agent, stage, startedAt) {
    let readOnlyCheck = await pinReadOnlyCheckout(checkout, null, false);
    let after = await settleReadOnlyChecks([{ id, readOnlyCheck }], () => true);
    return {
      id, cardId: 'delivery', boardId: f.boardId, status: 'completed', readOnly: true,
      workingDir: checkout, readOnlyCheck: { ...readOnlyCheck, ...after.get(id) },
      taskIds: [id + '-task'], roleRouting: { stage, agent }, leaseOwner: agent, startedAt, completedAt: startedAt + 20,
    };
  }
  async function execute() {
    let scope = scopeRevision(sg.get('workflowCards/delivery'));
    let execution = await run('inspect', 'inspector', 'execute', 1010);
    sg.set('workflowRuns/inspect', { ...execution, verification: { artifactRevision: head, scopeRevision: scope } });
    state.clock = 1100;
    let result = await call();
    assert.ok(result.receiptTarget, JSON.stringify(result));
    let suites = [{ name: 'unit', passed: 12, failed: 0, skipped: 0 }, { name: 'integration', passed: 3, failed: 0, skipped: 0 }];
    let reportSha256 = createHash('sha256').update(JSON.stringify(suites)).digest('hex');
    return { ...result.receiptTarget, author: 'maintenance', sourceActor: 'external-qa', session: 'original-session', reportSha256, verifiedAt: 1050, suites };
  }
  function receipt(report, key = privateKey) {
    let body = Buffer.from(JSON.stringify(report));
    return body.toString('base64url') + '.' + sign(null, body, key).toString('base64url');
  }
  async function audit() {
    let receiptId = sg.get('workflowCards/delivery/metadata/assignedCheckout/pull/receiptId');
    let review = await run('independent', f.audit.signedBy, 'audit', 1200);
    let revision = { scopeRevision: scopeRevision(sg.get('workflowCards/delivery')), artifactRevision: head, commit: head };
    sg.set('workflowRuns/independent', { ...review, auditRevision: { ...revision, receiptId, reviewPassedAt: 1221 } });
    sg.set('workflowChecks/delivery/checks/audit', { ...f.audit, ...revision, runId: review.id, at: 1221 });
    state.clock = 1300;
  }
  function merge() {
    delete request.gitPrepare;
    request.gitMerge = { number: 7, head, base, auditCardId: 'delivery' };
    return call();
  }
  return { f, call, checkout, head, base, git, execute, receipt, audit, merge, prepare, witness };
}

it('binds the actual linked PR branch, imports independent results, requires their review and reconciles after restart', async t => {
  let { f, call, checkout, head, execute, receipt, audit, merge } = preparation(t);
  let first = await call();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(f.sg.get('workflowCards/delivery/cwd'), checkout);
  assert.equal(f.sg.get('workflowCards/delivery/metadata/assignedCheckout/pull/actor'), 'orchestrator');
  assert.equal((await call()).receiptTarget, null);
  let report = await execute();
  f.request.gitPrepare.receipt = receipt(report);
  let imported = await call();
  assert.ok(imported.receiptId, JSON.stringify(imported));
  let host = f.sg.get('workflowChecks/delivery/hostVerification');
  assert.equal(host.author, 'maintenance');
  assert.equal(host.imported.actor, 'orchestrator');
  assert.equal(host.runId, 'inspect');
  assert.equal(host.artifactRevision, head);
  assert.equal((await call()).error, 'prepare_conflict');
  assert.equal((await merge()).error, 'merge_audit');
  await audit();
  f.sg.flush();
  f.restart();
  assert.equal(f.sg.get('workflowChecks/delivery/checks/audit/runId'), 'independent');
  let delivered = await merge();
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  assert.equal((await merge()).gitMerge.sha, LANDED);
  assert.deepEqual(f.state.writes, [[REPO, 7, head]]);
});


it('refuses an unregistered or dirty checkout, another PR, a pause and a revoked grant before assignment', async t => {
  let { f, call, checkout, git, prepare } = preparation(t);
  let { sg, state } = f;
  let grants = state.grants;
  let branch = state.pull.head.ref;
  state.grants = grants.replace(prepare, '');
  assert.equal((await call()).error, 'prepare_permission');
  state.grants = grants;
  state.caller.taskId = 'foreign';
  assert.equal((await call()).error, 'merge_caller');
  state.caller.taskId = 'agent-task';
  state.pull.head.ref = 'other';
  assert.equal((await call()).error, 'prepare_checkout');
  state.pull.head.ref = branch;
  let file = path.join(checkout, 'untracked');
  fs.writeFileSync(file, 'keep');
  assert.equal((await call()).error, 'prepare_checkout');
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  fs.unlinkSync(file);
  sg.set('workflowCards/delivery/blockers', ['hold']);
  sg.set('workflowCards/delivery/metadata/pauseReasons', ['hold']);
  assert.equal((await call()).error, 'merge_hold');
  sg.set('workflowCards/delivery/blockers', []);
  sg.set('workflowCards/delivery/metadata/pauseReasons', []);
  sg.set('workflowCards/reviewed/cwd', checkout);
  assert.equal((await call()).error, 'prepare_busy');
  sg.set('workflowCards/reviewed/cwd', null);
  git('-C', checkout, 'switch', '--detach');
  assert.equal((await call()).error, 'prepare_checkout');
  git('-C', checkout, 'switch', branch);
  state.main = LANDED;
  assert.equal((await call()).error, 'merge_base');
  state.main = null;
  let pull = f.github.pull;
  f.github.pull = async () => {
    state.grants = GRANT;
    return pull();
  };
  assert.equal((await call()).error, 'prepare_changed');
  assert.equal(sg.get('workflowCards/delivery/metadata/assignedCheckout'), undefined);
  assert.deepEqual(state.writes, []);
});

it('refuses unauthenticated, stale, self-issued and failed test results without creating a check', async t => {
  let { f, call, receipt, execute, witness } = preparation(t);
  let { state, sg, request } = f;
  assert.equal((await call()).ok, true);
  let report = await execute();
  sg.set('workflowRuns/inspect/sessionChange', { actualSessionId: 'inspector-session' });
  sg.set('tasks/agent-task', { sessionId: 'deciding-session' });
  let input = request.gitPrepare;
  input.receipt = receipt(report, generateKeyPairSync('ed25519').privateKey);
  assert.equal((await call()).error, 'prepare_receipt');
  for (let patch of [
    { repository: 'other/site' }, { head: HEAD }, { base: BASE }, { number: 8 }, { cardId: 'reviewed' },
    { runId: 'old' }, { scope: 'old' }, { session: 'inspect-task' },
    { sourceActor: 'maintenance' }, { sourceActor: 'inspector' }, { session: 'inspector-session' }, { session: 'deciding-session' }, { reportSha256: '' }, { verifiedAt: 900 },
    { suites: [{ name: 'unit', passed: 3, failed: 1, skipped: 0 }] }, { suites: [] }, { waiver: true },
  ]) {
    input.receipt = receipt({ ...report, ...patch });
    let result = await call();
    assert.equal(result.error, 'prepare_receipt', JSON.stringify(patch));
  }
  let grants = state.grants;
  for (let author of ['orchestrator', 'inspector']) {
    state.grants = grants.replace('maintenance Ed25519:', author + ' Ed25519:');
    input.receipt = receipt({ ...report, author });
    assert.equal((await call()).error, 'prepare_receipt');
  }
  state.grants = grants.replace(witness, '');
  input.receipt = receipt(report);
  assert.equal((await call()).error, 'prepare_witness');
  state.grants = grants;
  sg.set('workflowRuns/inspect/readOnlyCheck/changed', true);
  assert.equal((await call()).error, 'prepare_execution');
  sg.set('workflowRuns/inspect/readOnlyCheck/changed', false);
  assert.equal(sg.get('workflowChecks/delivery'), undefined);
  sg.set('workflowChecks/delivery', { checks: { tests: { status: 'failed' } } });
  assert.equal((await call()).error, 'prepare_conflict');
  assert.equal(sg.get('workflowChecks/delivery/checks/tests/status'), 'failed');
  assert.deepEqual(state.writes, []);
});

it('refuses a stale audit, a revoked witness, a changed checkout and a later failure even after a valid import', async t => {
  let { f, call, receipt, execute, audit, merge, checkout, witness, head } = preparation(t);
  let { sg, state, request } = f;
  assert.equal((await call()).ok, true);
  request.gitPrepare.receipt = receipt(await execute());
  let responses = await Promise.all([call(), call()]);
  assert.equal(responses.filter(result => result.ok).length, 1);
  await audit();
  let field = 'workflowRuns/independent/auditRevision/receiptId';
  let id = sg.get(field);
  sg.set(field, 'superseded');
  assert.equal((await merge()).error, 'merge_audit');
  sg.set(field, id);
  let grants = state.grants;
  state.grants = grants.replace(witness, '');
  assert.equal((await merge()).error, 'prepare_witness');
  state.grants = grants;
  state.history.push({ commandHash: commandHash(['npm', 'test']), startCommit: head, exitReason: 'error', exitCode: 1 });
  assert.equal((await merge()).error, 'merge_checks');
  state.history = [];
  fs.writeFileSync(path.join(checkout, 'new.txt'), 'drift');
  assert.equal((await merge()).error, 'merge_revision');
  assert.deepEqual(state.writes, []);
});


it('cannot borrow a linked review if the delivery card acquires its own PR assignment during provider reads', async t => {
  let { github, sg, call, state, root } = fixture(t);
  let pull = github.pull;
  sg.set('workflowCards/reviewed/metadata/assignedCheckout', { projectId: 'site', root, path: root, pull: {} });
  assert.equal((await call()).error, 'merge_binding');
  sg.set('workflowCards/reviewed/metadata/assignedCheckout', null);
  github.pull = async () => {
    sg.set('workflowCards/delivery/metadata/assignedCheckout', { projectId: 'site', root, path: root, pull: {} });
    sg.set('workflowRuns/turn/workingDir', root);
    return pull();
  };
  assert.equal((await call()).error, 'merge_binding');
  assert.deepEqual(state.writes, []);
});
