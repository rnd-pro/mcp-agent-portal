import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { filesRevision } from '../../src/node/shared-copy/copy-files.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { git, read, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';

const PERSON = { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }) };

let place;
let stateGraph;
let service;
let calls;
let clock;
let stopAnswer;

function cardOf(id) {
  return service.getCard(id);
}

function createCard(id, files, extra = {}) {
  return service.createOrUpdateCard({
    id, title: `Change ${id}`, body: 'Work item.', columnId: 'in-progress', projectId: 'demo', domain: 'backend', owner: 'orchestrator',
    assignedAgent: 'backend-engineer', acceptanceCriteria: ['Done'], files, actor: 'test', ...extra,
  }).card;
}

function start(id, args = {}) {
  return service.orchestrateWorkItem({ cardId: id, ...args });
}

function runOf(id) {
  return Object.values(stateGraph.get('workflowRuns') ?? {}).filter(run => run.cardId === id).at(-1);
}

// The run of a card ends with an answer, and the board looks at it.
async function finish(id, output = 'Done.\nWORKFLOW_RESULT: completed') {
  let run = runOf(id);
  let tasks = new Map(run.taskIds.map(taskId => [taskId, {
    id: taskId, status: 'done', completedAt: clock + 1, updatedAt: clock + 1, result: { response: output },
  }]));
  await service.reconcileWorkflowRuntimeTasks({ boardId: run.boardId }, tasks, { drive: false });
}

function copyOf(id) {
  return cardOf(id).metadata.worktree;
}

function delegated() {
  return calls.filter(call => call.name === 'delegate_task').map(call => call.arguments);
}

beforeEach(() => {
  place = temporaryRepo();
  clock = Date.now();
  calls = [];
  stopAnswer = null;
  stateGraph = new StateGraph({
    snapshotPath: path.join(place.root, 'state.json'), walPath: path.join(place.root, 'state.wal'), chatsDir: path.join(place.root, 'chats'),
  });
  stateGraph.commit([{ op: 'set', path: 'projects/demo', value: { id: 'demo', name: 'Demo', path: place.repo, workingCopy: 'shared' } }], 'test');
  let ids = 0;
  service = createWorkflowBoardService({
    stateGraph,
    now: () => clock++,
    makeId: prefix => `${prefix}-${++ids}`,
    projectRoot: place.repo,
    worktreeRoot: path.join(place.root, 'copies'),
    proxyManager: {
      requestFromChild: async (server, _method, payload) => {
        calls.push(payload);
        if (['finish_task', 'cancel_task'].includes(payload.name)) return { content: [], structuredContent: { stop: stopAnswer } };
        return { content: [{ type: 'text', text: `Started task ${String(calls.length).padStart(8, '0')}-0000-4000-8000-000000000000` }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    },
    defaultPrincipal: PERSON.principal,
    branchPushOptions: { repositoryOf: url => (url.startsWith(place.root) ? 'example/demo' : null) },
  });
  service.updateWorkflowBoard({
    mode: 'autonomous',
    automation: {
      worktreeIsolation: true,
    },
  }, { gatedBy: 'board.control' });
});

afterEach(async () => {
  await stateGraph.flushChatWrites();
  stateGraph.flush();
  fs.rmSync(place.root, { recursive: true, force: true });
});

describe('board with one shared copy', () => {
  it('runs two cards in one copy at once, and tells each what is its own', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    assert.equal((await start('one')).ok, true);
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    assert.equal((await start('two')).ok, true);

    assert.equal(copyOf('one').path, copyOf('two').path);
    assert.equal(git(['worktree', 'list'], place.repo).split('\n').length, 2);
    let [first, second] = delegated();
    assert.equal(first.cwd, copyOf('one').path);
    assert.deepEqual([second.access_scope.sharedCopy.cardId, second.access_scope.sharedCopy.root], ['two', second.cwd]);
    assert.match(second.prompt, /SHARED Git checkout/);
    assert.match(second.prompt, /- src\/a\.js \(one\)/);
    assert.match(second.prompt, /claim_files with cardId=two/);
    assert.match(second.prompt, /tmp\/cards\/two\//);
    assert.doesNotMatch(second.prompt, /ISOLATED git worktree/);
  });

  it('makes a card wait for a held file without a failed run, and starts it after the commit', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/a.js', 'src/b.js']);
    await start('one');
    let waiting = await start('two');
    assert.equal(waiting.waiting, true, JSON.stringify(waiting));
    assert.equal(waiting.refusal.reason, 'file_claims');
    assert.equal(runOf('two'), undefined);
    assert.equal(delegated().length, 1);

    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    await finish('one');
    await commit('one', ['src/a.js']);
    assert.equal((await start('two')).ok, true);
    assert.equal(read(copyOf('two').path, 'src/a.js'), 'a2\n');
  });

  it('keeps the files of a stopped card for it, and parks nothing while the end of its run is not proven', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/a.js']);
    await start('one');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    let keepsFiles = async () => {
      assert.equal((await start('two')).refusal.reason, 'file_claims');
      let [record] = Object.values(stateGraph.get('workflowSharedCopies'));
      assert.deepEqual([record.claims.map(claim => [claim.cardId, claim.path]), record.parked], [[['one', 'src/a.js']], []]);
      assert.equal(read(copyOf('one').path, 'src/a.js'), 'a2\n');
    };

    let child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await once(child, 'spawn');
      stopAnswer = { ended: false, reason: 'process_alive_or_unknown', processes: [{ ...readProcessIdentity(child.pid), state: 'alive' }] };
      let stopped = await service.controlWorkItem({ cardId: 'one', action: 'stop', reason: 'Stopped by the owner.' });
      assert.equal(stopped.stopUnconfirmed, true);
      await finish('one');
      assert.equal(runOf('one').stopRequest.state, 'unconfirmed');
      let [{ runs }] = Object.values(stateGraph.get('workflowSharedCopies'));
      assert.deepEqual(runs.map(run => run.runId), [runOf('one').id], 'the run still counts in the copy');
      // A pause would park the files of a card that does not run.
      await service.controlWorkItem({ cardId: 'one', action: 'pause', reason: 'Paused by the owner.' });
      await keepsFiles();
    } finally {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    await finish('one');
    assert.equal(runOf('one').status, 'stopped');
  });

  it('keeps a held run listed until its end is proven, so that its late file stays with its card', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    stopAnswer = { ended: false, reason: 'the process did not exit within the wait', processes: [] };
    let run = runOf('one');
    let child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      let identity = null;
      for (let attempt = 0; attempt < 50 && !identity; attempt += 1) {
        identity = readProcessIdentity(child.pid);
        if (!identity) await new Promise(resolve => setTimeout(resolve, 100));
      }
      stateGraph.merge(`workflowRuns/${run.id}`, {
        workerProcesses: [{ pid: child.pid, startedAt: identity.startedAt, name: identity.name }],
      }, 'test');
      let pass = () => service.reconcileWorkflowRuntimeTasks({ boardId: run.boardId }, new Map(run.taskIds.map(taskId => [taskId, {
        id: taskId, status: 'lost', updatedAt: clock,
      }])), { drive: false });
      let listed = () => Object.values(stateGraph.get('workflowSharedCopies'))[0].runs.map(item => item.runId);
      await pass();
      assert.equal(runOf('one').stopRequest?.state, 'unconfirmed');
      assert.deepEqual(listed(), [run.id], 'the pass that holds the run');
      await pass();
      assert.deepEqual(listed(), [run.id], 'a later pass');
      // The held process writes one more file while a run of another card works.
      await start('two');
      writeFiles(copyOf('one').path, { 'src/c.js': 'late\n' });
      await finish('two');
      let [record] = Object.values(stateGraph.get('workflowSharedCopies'));
      assert.deepEqual(record.claims.filter(claim => claim.path === 'src/c.js'), [], 'the file is not given to the other card');
      assert.deepEqual(record.unassigned.map(entry => [entry.path, entry.cards.toSorted()]), [['src/c.js', ['one', 'two']]]);
      child.kill('SIGKILL');
      await once(child, 'exit');
      await pass();
      await pass();
      assert.deepEqual(listed(), []);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('keeps the claim of a held run on a new file that Git ignores, on the ticks of the board', async () => {
    createCard('one', ['src/a.js', 'src/new.gen']);
    createCard('two', ['src/b.js']);
    await start('one');
    await start('two');
    let run = runOf('one');
    fs.appendFileSync(path.join(place.repo, '.git/info/exclude'), '*.gen\n');
    writeFiles(copyOf('one').path, { 'src/new.gen': 'of one\n' });
    stopAnswer = { ended: false, reason: 'no answer', processes: [] };
    stateGraph.commit([{ op: 'set', path: `tasks/${run.taskIds[0]}`, value: { id: run.taskIds[0], status: 'lost', updatedAt: clock, runtimeSource: 'state_graph' } }], 'test');
    let record = () => Object.values(stateGraph.get('workflowSharedCopies'))[0];
    for (let tick = 0; tick < 3; tick += 1) {
      clock += 61_000;
      await service.reconcileTick.tickOnce();
      assert.equal(stateGraph.get(`workflowRuns/${run.id}`).stopRequest?.state, 'unconfirmed');
      assert.ok(record().runs.some(item => item.runId === run.id));
    }
    await finish('two');
    assert.deepEqual(record().claims.filter(claim => claim.path === 'src/new.gen').map(claim => claim.cardId), ['one']);
    assert.deepEqual(record().unassigned, []);
  });

  it('keeps the changed files of a card whose stop is confirmed', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/a.js']);
    await start('one');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    stopAnswer = { ended: true, reason: null, processes: [] };
    let stopped = await service.controlWorkItem({ cardId: 'one', action: 'stop', reason: 'Stopped by the owner.' });
    assert.equal(stopped.stopUnconfirmed, false);
    assert.equal(runOf('one').status, 'stopped');
    assert.equal((await start('two')).refusal.reason, 'file_claims');
    let [record] = Object.values(stateGraph.get('workflowSharedCopies'));
    assert.deepEqual([record.claims.map(claim => claim.cardId), record.parked], [['one'], []]);
    assert.equal(read(copyOf('one').path, 'src/a.js'), 'a2\n');
  });

  it('starts no card without files, and returns it to the orchestrator with the reason', async () => {
    createCard('none', []);
    await start('none');
    assert.equal(runOf('none').status, 'failed');
    assert.equal(delegated().length, 0);
    assert.match(JSON.stringify(cardOf('none').metadata), /names no files/);
    assert.equal(cardOf('none').metadata.routeRefusal.kind, 'file_claims');
  });

  it('holds another file for a running card, and gives files to a card before its first run', async () => {
    createCard('one', ['src/a.js']);
    createCard('later', []);
    await start('one');
    let worker = { principal: agentPrincipal({ id: 'backend-engineer', label: 'backend-engineer' }), verifiedTaskId: runOf('one').taskIds[0] };
    let more = await service.claimFiles({ cardId: 'one', files: ['src/c.js'] }, worker);
    assert.deepEqual(more.held, ['src/a.js', 'src/c.js'], JSON.stringify(more));
    assert.equal((await service.claimFiles({ cardId: 'one', files: ['src/b.js'], adopt: true }, worker)).error, 'orchestrator_required');
    assert.equal((await service.claimFiles({ cardId: 'later', files: ['src/b.js'] }, worker)).ok, false, 'a worker claims for its own card only');

    assert.equal((await service.claimFiles({ cardId: 'later', files: ['src/b.js'] }, PERSON)).ok, true);
    assert.deepEqual(cardOf('later').files, ['src/b.js']);
    assert.equal((await start('later')).ok, true);
    assert.equal((await service.claimFiles({ cardId: 'later', files: ['src/c.js'] }, PERSON)).error, 'files_held');
  });

  it('refuses the request that closes a cycle and asks the orchestrator to decide', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    await start('two');
    assert.equal((await service.claimFiles({ cardId: 'one', files: ['src/b.js'] }, PERSON)).error, 'files_held');
    assert.equal((await service.claimFiles({ cardId: 'two', files: ['src/a.js'] }, PERSON)).error, 'files_held_in_a_cycle');
    let [asked] = cardOf('two').metadata.returns.filter(item => item.kind === 'needs_decision');
    assert.match(asked.detail, /each need files another of them holds/);
    assert.deepEqual(cardOf('two').files, ['src/b.js'], 'a refused request leaves the card as it was');
  });

  async function commit(id, paths) {
    let revision = (await filesRevision(copyOf(id).path, paths)).key;
    stateGraph.commit([{ op: 'set', path: `workflowChecks/${id}`, value: {
      schema: 'workflow-checks/v1', cardId: id, updatedAt: clock, updatedBy: 'test',
      checks: { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: revision, at: clock } },
    } }], 'test');
    let card = cardOf(id);
    stateGraph.merge(`workflowCards/${id}`, {
      metadata: { ...card.metadata, commitDecisionPending: { runId: runOf(id).id, at: clock++, owner: 'orchestrator' } },
    }, 'test');
    let reviewed = await service.reviewCardCommitForCard({
      cardId: id, commitReview: { paths, message: { subject: `fix: change ${id}`, body: '' } },
    }, PERSON);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));
    let committed = await service.commitCardForCard({ cardId: id }, PERSON);
    assert.equal(committed.ok, true, JSON.stringify(committed));
    return committed.commit;
  }

  it('commits, completes and closes a card beside the edits of another one', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    await start('two');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n', 'src/b.js': 'half done\n' });
    await finish('one');
    let landed = await commit('one', ['src/a.js']);
    assert.deepEqual(landed.paths, ['src/a.js']);
    git(['read-tree', 'HEAD^'], copyOf('one').path);
    assert.equal((await service.commitCardForCard({ cardId: 'one' }, PERSON)).ok, false, 'the recorded commit waits for the decision');
    assert.equal(git(['status', '--porcelain'], copyOf('one').path), 'M src/b.js', 'the call refreshes an index the commit left behind');
    let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(read(copyOf('two').path, 'src/b.js'), 'half done\n');
    let { copies: [report] } = await service.getCopiesReport();
    assert.deepEqual(report.claims.map(claim => claim.cardId), ['two']);
    assert.deepEqual([report.shared.ahead, report.integration.ready, report.integration.commit], [1, true, landed.sha]);
    assert.equal(report.integration.fastForward, true);
    writeFiles(place.repo, { 'src/c.js': 'a person edits\n' });
    let { copies: [busy] } = await service.getCopiesReport();
    assert.equal(busy.integration.ready, false);
    assert.match(busy.integration.blocked[0], /1 changed files/);
    assert.equal(read(place.repo, 'src/c.js'), 'a person edits\n');
  });

  it('pushes a commit beside the board, and the card and its closing do not notice', async t => {
    let remote = path.join(place.root, 'remote.git');
    git(['init', '-q', '--bare', '-b', 'main', remote], place.root);
    git(['remote', 'add', 'origin', remote], place.repo);
    git(['push', '-q', 'origin', 'main'], place.repo);
    let memory = path.join(place.root, 'memory');
    writeFiles(memory, { 'workspace/demo/context.md': '## Agent Permissions\n\nAgent Permissions · Owner 2026-01-02 · '
      + 'Milestone saves to development branches. Mode: allowed within stated scope. Push finished stages in example/demo.\n' });
    let before = process.env.AGENT_PORTAL_MEMORY_ROOT;
    process.env.AGENT_PORTAL_MEMORY_ROOT = memory;
    t.after(() => {
      if (before === undefined) delete process.env.AGENT_PORTAL_MEMORY_ROOT;
      else process.env.AGENT_PORTAL_MEMORY_ROOT = before;
    });
    let pushOf = id => stateGraph.get(`workflowBranchPushes/${id}`);
    let arrived = async id => {
      for (let tries = 0; pushOf(id).state === 'due' && tries < 100; tries += 1) await new Promise(resolve => setTimeout(resolve, 50));
      return pushOf(id);
    };
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    await start('two');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n', 'src/b.js': 'half done\n' });
    await finish('one');
    let landed = await commit('one', ['src/a.js']);
    assert.equal(pushOf('one').state, 'due', 'the answer does not wait for the push');
    let version = cardOf('one').version;
    let pushed = await arrived('one');
    assert.equal(pushed.state, 'pushed', JSON.stringify(pushed));
    assert.equal(cardOf('one').version, version);
    let [name] = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent-portal-shared-*'], remote).split('\n');
    assert.equal(git(['rev-parse', name], remote), landed.sha);
    assert.equal(git(['show', `${name}:src/b.js`], remote), 'b1', 'the open file of the other card stays here');
    assert.equal((await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON)).ok, true);
  });

  it('tells the orchestrator once that the copy cannot follow its base', async () => {
    createCard('one', ['src/a.js']);
    await start('one');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    await finish('one');
    await commit('one', ['src/a.js']);
    writeFiles(place.repo, { 'src/a.js': 'of the base\n' });
    git(['commit', '-qam', 'newer'], place.repo);
    createCard('two', ['src/b.js']);
    await start('two');
    let notes = () => cardOf('two').metadata.returns.filter(item => /behind main, because its own commits conflict in src\/a\.js/.test(item.detail));
    assert.equal(notes().length, 1);
    assert.match(delegated().at(-1).prompt, /1 commits behind main, because its own commits conflict in src\/a\.js/);
    await finish('two');
    await start('two', { force: true });
    assert.equal(notes().length, 1);
  });

  it('judges a read-only run by the files of its card', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    await finish('one');
    await start('two');
    stateGraph.merge('workflowCards/one', { columnId: 'quality-audit', lifecycle: 'idle', assignedAgent: 'code-reviewer' }, 'test');
    let audit = await start('one', { read_only: true, force: true });
    assert.equal(audit.ok, true, JSON.stringify(audit));
    assert.deepEqual(audit.run.readOnlyCheck.files, ['src/a.js']);
    assert.match(delegated().at(-1).prompt, /git diff HEAD -- 'src\/a\.js'/);
    writeFiles(copyOf('two').path, { 'src/b.js': 'edited beside the audit\n' });
    await finish('one', 'Fine.\nWORKFLOW_RESULT: approved');
    assert.equal(runOf('one').readOnlyCheck.changed, false);
  });

  it('starts a card again after one of its files became ignored', async () => {
    createCard('one', ['src/a.js', 'notes.txt', path.join(place.repo, 'log.txt')]);
    await start('one');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n', 'notes.txt': 'mine\n', 'log.txt': 'line\n', '.gitignore': 'dist/\n*.txt\n' });
    await finish('one');
    assert.deepEqual(cardOf('one').files, ['src/a.js']);
    assert.ok(cardOf('one').metadata.returns.some(item => /notes\.txt \(saved in commit/.test(item.detail)));
    let again = await start('one', { force: true });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(runOf('one').status, 'running');
  });

  it('gives a card its own copy when the board explicitly requests isolation', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { worktreeIsolation: true } }, { gatedBy: 'board.control' });
    stateGraph.updateProject('demo', { workingCopy: 'own' }, 'test');
    createCard('one', []);
    assert.equal((await start('one')).ok, true);
    assert.equal(copyOf('one').shared, undefined);
    assert.equal(copyOf('one').branch, 'agent-portal/one');
    assert.equal(delegated()[0].access_scope.sharedCopy, undefined);
    assert.match(delegated()[0].prompt, /ISOLATED git worktree/);
    assert.deepEqual((await service.getCopiesReport()).copies, []);
  });

  it('lets a card finish in the shared copy after a switch back on a board without copies per card', async () => {
    createCard('one', ['src/a.js']);
    await start('one');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    await finish('one');
    service.updateWorkflowBoard({ mode: 'manual' }, { gatedBy: 'board.control' });
    stateGraph.updateProject('demo', { workingCopy: 'own' }, 'test');
    assert.equal((await start('one', { force: true })).ok, true);
    assert.equal(delegated().at(-1).cwd, copyOf('one').path);
    let [record] = Object.values(stateGraph.get('workflowSharedCopies'));
    assert.deepEqual(record.runs.map(run => run.cardId), ['one'], 'the run holds its files as before');
  });

  it('keeps the record of the copy on a closed card, and the copy', async () => {
    createCard('one', ['src/a.js']);
    await start('one');
    await finish('one');
    stateGraph.merge('workflowCards/one', { columnId: 'rejected', lifecycle: 'idle' }, 'test');
    await service.reconcileWorkflowRuntimeTasks({ boardId: runOf('one').boardId }, new Map(), { drive: true });
    assert.equal(copyOf('one').retained, undefined);
    assert.equal(fs.existsSync(copyOf('one').path), true);
  });
});
