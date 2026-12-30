import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const LANDED = 'c'.repeat(40);
const REPO = 'example/site';
const GRANT = 'Agent Permissions · Owner · Merge into main. Mode: allowed within stated scope. Merge changes in example/site after independent audit.';

function fixture(t, { mockCommands = false } = {}) {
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
    async parents() { return [BASE, HEAD]; },
  };
  let gitMergeOptions = {
    ...(!mockCommands ? { github, repository: async () => REPO, clean: async () => state.clean !== false } : {}),
    history: () => state.history,
    ruleOf: (project, repo) => mergeIntoMainRule(project, repo, { memory }),
    revisionOf: async () => ({ key: 'artifact', commit: HEAD, dirty: false, paths: ['src/main.js'] }),
  };
  let create = () => createWorkflowBoardService({
    stateGraph: sg, now: () => 1000, projectRoot: root, ledgerDir: root, orchestratorLeaseDir: null, gitMergeOptions,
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
  return { state, sg, github, call, request, audit, boardId, restart, root };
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
    { number: 8 }, { base: { ...base, ref: 'release' } }, { base: { ...base, sha: LANDED } },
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
  assert.equal((await call()).ok, true);
  assert.deepEqual(calls.filter(args => args.includes('PUT')), [
    ['gh', 'api', '--hostname', 'github.com', '--method', 'PUT', '-f', 'sha=' + HEAD, '-f', 'merge_method=merge', 'repos/example/site/pulls/7/merge'],
  ]);
});
