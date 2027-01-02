import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { sharedCopyRefusal } from '../../packages/agent-pool-mcp/src/runner/shared-copy-guard.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { NO_CONTENT_REVISION } from '../../src/node/project-graph/content-revision.js';
import { normalizeWorkflowReturnEvent } from '../../src/iso/workflow-board.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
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
async function finish(id, output = 'Done.\nWORKFLOW_RESULT: completed', drive = false) {
  let run = runOf(id);
  let tasks = new Map(run.taskIds.map(taskId => [taskId, {
    id: taskId, status: 'done', completedAt: clock + 1, updatedAt: clock + 1, result: { response: output }, events: [{ text: output }],
  }]));
  await service.reconcileWorkflowRuntimeTasks({ boardId: run.boardId }, tasks, { drive });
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

  describe('with a report card that names no files', () => {
    const REPORT = 'tmp/cards/report/report.md';

    beforeEach(async () => {
      createCard('report', [], { metadata: { deliverable: 'result' } });
      let started = await start('report');
      assert.equal(started.ok, true, JSON.stringify(started));
    });

    function auditRun() {
      stateGraph.merge('workflowCards/report', { columnId: 'quality-audit', lifecycle: 'idle', assignedAgent: 'code-reviewer' }, 'test');
      return start('report', { force: true });
    }

    it('starts it without a claim, and lets it write only in its folder', async () => {
      let [{ prompt, cwd, access_scope: { sharedCopy } }] = delegated();
      assert.deepEqual(Object.values(stateGraph.get('workflowSharedCopies'))[0].claims, []);
      assert.match(prompt, /This card delivers a report and holds no file\. Change no file of the project[^\n]*tmp\/cards\/report\//);
      let edit = file => sharedCopyRefusal('Write', { file_path: path.join(cwd, file) }, { sharedCopy }, cwd);
      assert.equal(edit(REPORT), null);
      assert.match(edit('src/a.js'), /not held by this card/);
      assert.match(edit('tmp/cards/other/report.md'), /not held by this card/);

      let worker = { principal: agentPrincipal({ id: 'backend-engineer', label: 'backend-engineer' }), verifiedTaskId: runOf('report').taskIds[0] };
      let claimed = await service.claimFiles({ cardId: 'report', files: ['src/a.js'] }, worker);
      assert.equal(claimed.error, 'orchestrator_required', JSON.stringify(claimed));
      assert.match(edit('src/a.js'), /not held by this card/);
      assert.equal((await service.claimFiles({ cardId: 'report', files: ['src/a.js'] }, PERSON)).ok, true, 'the orchestrator can decide otherwise');
    });

    it('gives its report to the audit and keeps it after the close', async () => {
      writeFiles(copyOf('report').path, { [REPORT]: 'findings\n' });
      await finish('report', `The report is written.\nOUTPUT_FILE: ${REPORT}\nWORKFLOW_RESULT: completed`);
      await auditRun();
      assert.deepEqual(runOf('report').auditRevision.outputs.files.map(file => file.path), [REPORT]);
      await finish('report', 'Read everything.\nCOMPLETION_PROOF: PASS', true);
      let done = await service.completeCard({ cardId: 'report', reason: 'The result is a report.' }, PERSON);
      assert.equal(done.ok, true, JSON.stringify(done));
      await service.reconcileWorkflowRuntimeTasks({ boardId: runOf('report').boardId }, new Map(), { drive: true });
      assert.equal(cardOf('report').columnId, 'done');
      let { outputs } = cardOf('report').metadata;
      assert.equal(read(outputs.dir, REPORT), 'findings\n');
    });

    it('reports a project file it changed, and commits nothing of it', async () => {
      writeFiles(copyOf('report').path, { 'src/a.js': 'by a script\n' });
      await finish('report');
      let [record] = Object.values(stateGraph.get('workflowSharedCopies'));
      assert.deepEqual([record.claims, record.unassigned.map(entry => entry.path)], [[], ['src/a.js']]);
      assert.ok(cardOf('report').metadata.returns.some(item => /src\/a\.js changed, and no card holds them/.test(item.detail)));
      await auditRun();
      assert.match(delegated().at(-1).prompt, /- src\/a\.js \(held by no card\)/);
      let reviewed = await service.reviewCardCommitForCard({
        cardId: 'report', commitReview: { paths: ['src/a.js'], message: { subject: 'fix: change a', body: '' } },
      }, PERSON);
      assert.notEqual(reviewed.committable, true, JSON.stringify(reviewed));
    });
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

  it('closes a card whose approved commit landed, when it holds its file again unchanged, and frees the file once', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    writeFiles(copyOf('one').path, { 'src/a.js': 'a2\n' });
    await finish('one');
    let landed = await commit('one', ['src/a.js']);
    let approval = cardOf('one').metadata.commitApproval;
    let claimed = await service.claimFiles({ cardId: 'one', files: ['src/a.js'] }, PERSON);
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    let empty = (await filesRevision(copyOf('one').path, ['src/a.js'])).key;
    assert.equal(empty, NO_CONTENT_REVISION, 'the held file is unchanged, so the revision is empty');
    assert.notEqual(empty, approval.artifactRevision);
    let run = runOf('one');
    stateGraph.commit([{ op: 'set', path: `workflowRuns/${run.id}`, value: {
      ...run,
      status: 'completed',
      leaseOwner: 'code-reviewer',
      roleRouting: { stage: 'audit' },
      auditRevision: {
        artifactRevision: approval.artifactRevision,
        scopeRevision: scopeRevision(cardOf('one')),
        passedAt: approval.reviewedAt - 1,
      },
    } }], 'test');
    stateGraph.commit([{ op: 'set', path: 'workflowChecks/one', value: {
      schema: 'workflow-checks/v1', cardId: 'one', updatedAt: clock, updatedBy: 'test',
      checks: { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: empty, at: clock } },
    } }], 'test');
    stateGraph.merge('workflowCards/one', {
      metadata: { ...cardOf('one').metadata, commitDecisionPending: { runId: run.id, at: clock++, owner: 'orchestrator' } },
    }, 'test');
    let publishedBefore = cardOf('one').metadata.publication.commits.length;
    let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(cardOf('one').metadata.commitDecision.decision, 'committed');
    assert.equal(cardOf('one').metadata.commitDecision.artifactRevision, NO_CONTENT_REVISION);
    assert.deepEqual(cardOf('one').metadata.commitDecision.commits, [landed.sha]);
    assert.notEqual(cardOf('one').columnId, 'done', 'the decision does not close the card');
    let before = (await service.getCopiesReport()).copies[0].claims.filter(claim => claim.cardId === 'one');
    assert.equal(before.length, 1, 'the claim is kept until the board closes the card');
    stateGraph.merge('workflowCards/one', { columnId: 'quality-audit' }, 'test');
    await service.reconcileWorkflowRuntimeTasks({ boardId: runOf('one').boardId }, new Map(), { drive: true });
    assert.equal(cardOf('one').columnId, 'done', 'the board pass closes the card');
    let { copies: [report] } = await service.getCopiesReport();
    assert.equal(report.claims.some(claim => claim.cardId === 'one'), false, 'the closed card holds no file');
    assert.equal(cardOf('one').metadata.publication.commits.length, publishedBefore, 'no second publication entry');
    let again = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(again.ok, true, JSON.stringify(again));
    await service.reconcileWorkflowRuntimeTasks({ boardId: runOf('one').boardId }, new Map(), { drive: true });
    assert.equal(cardOf('one').metadata.publication.commits.length, publishedBefore, 'a second call adds nothing');
    let next = await service.claimFiles({ cardId: 'two', files: ['src/a.js'] }, PERSON);
    assert.equal(next.ok, true, 'another card may hold the file after the close');
  });

  // Card one has landed its approved commit and holds the file unchanged, with its audit passed; the file is still claimed.
  async function landedAndAudited(id) {
    writeFiles(copyOf(id).path, { 'src/a.js': 'a2\n' });
    await finish(id);
    let landed = await commit(id, ['src/a.js']);
    let approval = cardOf(id).metadata.commitApproval;
    let claimed = await service.claimFiles({ cardId: id, files: ['src/a.js'] }, PERSON);
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    let empty = (await filesRevision(copyOf(id).path, ['src/a.js'])).key;
    assert.equal(empty, NO_CONTENT_REVISION, 'the held file is unchanged, so the revision is empty');
    let run = runOf(id);
    stateGraph.commit([{ op: 'set', path: `workflowRuns/${run.id}`, value: {
      ...run,
      status: 'completed',
      leaseOwner: 'code-reviewer',
      roleRouting: { stage: 'audit' },
      auditRevision: {
        artifactRevision: approval.artifactRevision,
        scopeRevision: scopeRevision(cardOf(id)),
        passedAt: approval.reviewedAt - 1,
      },
    } }], 'test');
    stateGraph.commit([{ op: 'set', path: `workflowChecks/${id}`, value: {
      schema: 'workflow-checks/v1', cardId: id, updatedAt: clock, updatedBy: 'test',
      checks: { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: empty, at: clock } },
    } }], 'test');
    stateGraph.merge(`workflowCards/${id}`, {
      metadata: { ...cardOf(id).metadata, commitDecisionPending: { runId: run.id, at: clock++, owner: 'orchestrator' } },
    }, 'test');
    return { landed, approval };
  }

  async function closeByBoard(id) {
    stateGraph.merge(`workflowCards/${id}`, { columnId: 'quality-audit' }, 'test');
    await service.reconcileWorkflowRuntimeTasks({ boardId: runOf(id).boardId }, new Map(), { drive: true });
  }

  it('closes a card whose file another card claimed after its audit passed and before complete_card', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    let { landed } = await landedAndAudited('one');
    let taken = await service.claimFiles({ cardId: 'two', files: ['src/a.js'] }, PERSON);
    assert.equal(taken.ok, true, JSON.stringify(taken));
    let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(cardOf('one').metadata.commitDecision.commits, [landed.sha]);
    await closeByBoard('one');
    assert.equal(cardOf('one').columnId, 'done', 'the board pass closes the card without a new audit');
  });

  it('closes a card whose file another card claimed after complete_card and before the board pass', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    let { landed } = await landedAndAudited('one');
    let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(cardOf('one').metadata.commitDecision.commits, [landed.sha]);
    let taken = await service.claimFiles({ cardId: 'two', files: ['src/a.js'] }, PERSON);
    assert.equal(taken.ok, true, JSON.stringify(taken));
    await closeByBoard('one');
    assert.equal(cardOf('one').columnId, 'done', 'the board pass closes the card without a new audit');
  });

  it('closes a landed card when another card committed a later version of its file in the same copy', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    let { landed } = await landedAndAudited('one');
    let taken = await service.claimFiles({ cardId: 'two', files: ['src/a.js'] }, PERSON);
    assert.equal(taken.ok, true, JSON.stringify(taken));
    await start('two');
    writeFiles(copyOf('two').path, { 'src/a.js': 'a3 by two\n' });
    await finish('two');
    let later = await commit('two', ['src/a.js']);
    let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(cardOf('one').metadata.commitDecision.commits, [landed.sha]);
    await closeByBoard('one');
    assert.equal(cardOf('one').columnId, 'done', 'the approved commit is in the branch beneath the later commit');
    assert.equal(git(['rev-parse', 'HEAD'], copyOf('two').path), later.sha, 'the later commit of the other card stays the head');
    assert.equal(read(copyOf('two').path, 'src/a.js'), 'a3 by two\n', 'the other card keeps its file content');
    assert.equal(cardOf('two').columnId === 'done', false, 'the other card is not closed by this');
  });

  async function laterCommitBy(id, content) {
    writeFiles(copyOf(id).path, { 'src/a.js': content });
    await finish(id);
    return commit(id, ['src/a.js']);
  }

  // Card one landed its approved commit; card two then committed a later version of the same file in the shared copy.
  async function freedByLaterCommit() {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    await start('one');
    let { landed } = await landedAndAudited('one');
    let taken = await service.claimFiles({ cardId: 'two', files: ['src/a.js'] }, PERSON);
    assert.equal(taken.ok, true, JSON.stringify(taken));
    await start('two');
    let later = await laterCommitBy('two', 'a3 by two\n');
    return { landed, later };
  }

  it('leaves a dependent card blocked until its card_done upstream closes, and releases it exactly once', async () => {
    createCard('one', ['src/a.js']);
    createCard('two', ['src/b.js']);
    createCard('three', ['src/c.js']);
    assert.equal(service.linkDependency({ cardId: 'three', dependsOn: ['one'] }).ok, true);
    assert.equal(cardOf('three').lifecycle, 'blocked', 'the dependent card waits for its upstream');
    await start('one');
    await landedAndAudited('one');
    let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(cardOf('three').lifecycle, 'blocked', 'the dependent card stays blocked before the board closes the upstream');
    let publishedBefore = cardOf('one').metadata.publication.commits.length;
    await closeByBoard('one');
    assert.equal(cardOf('one').columnId, 'done');
    assert.equal(cardOf('three').lifecycle, 'blocked', 'the release waits for the release tick');
    let released = service.releaseDependencies(runOf('one').boardId).released;
    assert.deepEqual(released.map(entry => entry.cardId), ['three'], 'the release tick releases the dependent card once');
    assert.equal(cardOf('three').lifecycle, 'queued');
    assert.equal(service.releaseDependencies(runOf('one').boardId).released.length, 0, 'a further tick releases nothing');
    let again = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(again.ok, true, JSON.stringify(again));
    await service.reconcileWorkflowRuntimeTasks({ boardId: runOf('one').boardId }, new Map(), { drive: true });
    assert.equal(cardOf('one').metadata.publication.commits.length, publishedBefore, 'no second publication entry');
    assert.equal(service.releaseDependencies(runOf('one').boardId).released.length, 0, 'the second close releases nothing');
    assert.equal(service.releaseDependencies(runOf('one').boardId).released.length, 0, 'the repeated close releases nothing');
    assert.equal(cardOf('three').lifecycle, 'queued');
  });

  it('closes a landed card once after two later commits of its file by another card before the board pass', async () => {
    let { landed } = await freedByLaterCommit();
    let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
    assert.equal(done.ok, true, JSON.stringify(done));
    await service.claimFiles({ cardId: 'two', files: ['src/a.js'] }, PERSON);
    await laterCommitBy('two', 'a4 by two\n');
    await closeByBoard('one');
    assert.equal(cardOf('one').columnId, 'done', 'the board pass closes the card once');
    assert.deepEqual(cardOf('one').metadata.commitDecision.commits, [landed.sha]);
    let closedAt = cardOf('one').metadata.enteredColumnAt;
    await service.reconcileWorkflowRuntimeTasks({ boardId: runOf('one').boardId }, new Map(), { drive: true });
    assert.equal(cardOf('one').metadata.enteredColumnAt, closedAt, 'a later pass adds no close');
  });

  for (let refused of [
    { name: 'a PASS that does not cover the approval revision', mutate: () => {
      let run = runOf('one');
      stateGraph.commit([{ op: 'set', path: `workflowRuns/${run.id}`, value: {
        ...run, auditRevision: { ...run.auditRevision, artifactRevision: 'other' },
      } }], 'test');
    } },
    { name: 'a changed manifest', mutate: () => stateGraph.merge('workflowCards/one', {
      metadata: { ...cardOf('one').metadata, commitManifest: ['src/a.js', 'src/z.js'] },
    }, 'test') },
  ]) {
    it(`refuses to close a landed card whose file another card committed later, with ${refused.name}`, async () => {
      await freedByLaterCommit();
      refused.mutate();
      let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
      assert.equal(done.ok, false, `completed despite ${refused.name}`);
      assert.equal(done.error, 'approval_stale', JSON.stringify(done));
      await closeByBoard('one');
      assert.notEqual(cardOf('one').columnId, 'done', `closed despite ${refused.name}`);
    });
  }

  const REFUSED_LANDING = [
    {
      name: 'a dirty held file',
      error: 'audit_required',
      mutate: () => writeFiles(copyOf('one').path, { 'src/a.js': 'dirty\n' }),
    },
    {
      name: 'a changed scope',
      error: 'approval_stale',
      mutate: () => stateGraph.merge('workflowCards/one', { body: 'Work item, widened after the audit.' }, 'test'),
    },
    {
      name: 'a changed manifest',
      error: 'approval_stale',
      mutate: () => stateGraph.merge('workflowCards/one', {
        metadata: { ...cardOf('one').metadata, commitManifest: ['src/a.js', 'src/z.js'] },
      }, 'test'),
    },
    {
      name: 'no current independent PASS',
      error: 'audit_required',
      mutate: () => stateGraph.commit([{ op: 'set', path: 'workflowChecks/one', value: {
        schema: 'workflow-checks/v1', cardId: 'one', updatedAt: clock, updatedBy: 'test',
        checks: { audit: { status: 'failed', signedBy: 'code-reviewer', artifactRevision: 'other', at: clock } },
      } }], 'test'),
    },
    {
      name: 'a PASS that does not cover the approval revision',
      error: 'approval_stale',
      mutate: () => {
        let run = runOf('one');
        stateGraph.commit([{ op: 'set', path: `workflowRuns/${run.id}`, value: {
          ...run,
          auditRevision: { ...run.auditRevision, artifactRevision: 'other' },
        } }], 'test');
      },
    },
    {
      name: 'a publication entry of another approval',
      error: 'approval_stale',
      mutate: () => stateGraph.merge('workflowCards/one', {
        metadata: {
          ...cardOf('one').metadata,
          publication: {
            ...cardOf('one').metadata.publication,
            commits: cardOf('one').metadata.publication.commits.map(entry => ({ ...entry, approvalId: 'unmatched' })),
          },
        },
      }, 'test'),
    },
  ];

  for (let refused of REFUSED_LANDING) {
    it(`refuses to close a landed card with ${refused.name}, and keeps its claim`, async () => {
      createCard('one', ['src/a.js']);
      createCard('two', ['src/b.js']);
      await start('one');
      await landedAndAudited('one');
      refused.mutate();
      let done = await service.completeCard({ cardId: 'one', reason: 'The change is committed.' }, PERSON);
      assert.equal(done.ok, false, `completed despite ${refused.name}`);
      assert.equal(done.error, refused.error, `${refused.name}: ${JSON.stringify(done)}`);
      await closeByBoard('one');
      assert.notEqual(cardOf('one').columnId, 'done', `closed despite ${refused.name}`);
      let { copies: [report] } = await service.getCopiesReport();
      assert.equal(report.claims.some(claim => claim.cardId === 'one'), true, 'the claim is kept');
    });
  }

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

describe('a card that waits for the files of another card', () => {
  async function ticks(count) {
    for (let tick = 0; tick < count; tick += 1) {
      clock += 61_000;
      await service.reconcileTick.tickOnce();
    }
  }

  let runsOf = id => Object.values(stateGraph.get('workflowRuns')).filter(run => run.cardId === id);
  let turnsOf = id => runsOf(id).filter(run => run.status !== 'recovery_detected');
  let fileNotices = () => cardOf('holder').metadata.returns.filter(event => event.eventId?.startsWith('file-claims-stop:'));

  // The audit of the holder passed, and its files are not committed.
  async function auditedHolder(id = 'holder', file = 'src/a.js') {
    createCard(id, [file]);
    await start(id);
    writeFiles(copyOf(id).path, { [file]: 'a2\n' });
    await finish(id);
    stateGraph.merge(`workflowCards/${id}`, { columnId: 'quality-audit' }, 'test');
    await start(id, { force: true });
    await finish(id, 'Checked.\nWORKFLOW_RESULT: completed\nCOMPLETION_PROOF: PASS');
    let { id: runId } = runOf(id);
    let { metadata } = cardOf(id);
    stateGraph.merge(`workflowCards/${id}`, {
      metadata: {
        ...metadata,
        commitDecisionPending: {
          runId,
          at: clock,
          owner: 'orchestrator',
        },
        returns: [normalizeWorkflowReturnEvent({
          kind: 'discovered',
          detail: 'Audit PASSED. Decide on the commit.',
        }, {
          now: clock,
          correlationId: id,
          raisedBy: 'daemon',
          runId,
          eventId: `commit-decision-${runId}`,
        })],
      },
    }, 'test');
    await ticks(2);
    assert.equal(runOf(id).status, 'running', 'the orchestrator decides on the commit');
  }

  function queueWaiter(id = 'waiter') {
    createCard(id, ['src/a.js', 'src/b.js']);
    assert.equal(service.enqueueWorkItem(service.ensureBoard(), cardOf(id), {}).ok, true);
  }

  it('gives the orchestrator of the holder one turn when nothing else wakes it', async () => {
    await auditedHolder();
    queueWaiter();
    await ticks(3);
    assert.deepEqual(fileNotices(), [], 'the holder works');
    await finish('holder', 'The other card corrects the file first.\nWORKFLOW_RESULT: needs_follow_up');
    let turns = turnsOf('holder').length;
    await ticks(3);

    assert.equal(fileNotices().length, 1);
    assert.match(fileNotices()[0].detail, /waiter.*src\/a\.js.*holder/s);
    assert.equal(turnsOf('holder').length, turns + 1);
    assert.equal(runOf('holder').status, 'running');
    assert.match(delegated().at(-1).prompt, /src\/a\.js/);

    await finish('holder', 'Nothing new.\nWORKFLOW_RESULT: needs_follow_up');
    await ticks(6);
    assert.equal(turnsOf('holder').length, turns + 1, 'one turn for one wait');
    assert.equal(service.cardWaiting('waiter').reason, 'capacity');
    let [record] = Object.values(stateGraph.get('workflowSharedCopies'));
    assert.deepEqual(record.claims.map(claim => claim.cardId), ['holder']);
    assert.deepEqual([cardOf('holder').columnId, cardOf('waiter').columnId], ['quality-audit', 'in-progress']);
    let shown = (await service.getBoardProjectionWithRuntime({})).cards.find(card => card.id === 'waiter');
    assert.equal(shown.waiting.reason, 'stopped');
    assert.match(shown.waiting.message, /holder.*nobody decided on the commit/);
  });

  it('gives one turn for all waiting cards and announces each stop once', async () => {
    let announced = [];
    let { warn } = console;
    console.warn = (...parts) => {
      let text = parts.join(' ');
      if (text.includes('frozen card')) announced.push(...text.match(/waiter-\w+@/g) ?? []);
    };
    try {
      await auditedHolder();
      queueWaiter('waiter-a');
      queueWaiter('waiter-b');
      await ticks(3);
      await finish('holder', 'The other cards go first.\nWORKFLOW_RESULT: needs_follow_up');
      let turns = turnsOf('holder').length;
      await ticks(3);
      assert.equal(fileNotices().length, 1);
      for (let id of ['waiter-a', 'waiter-b']) assert.match(fileNotices()[0].detail, new RegExp(`${id} needs src/a\\.js`));
      await finish('holder', 'Nothing new.\nWORKFLOW_RESULT: needs_follow_up');
      await ticks(6);
      assert.equal(turnsOf('holder').length, turns + 1);
      assert.deepEqual(announced.sort(), ['waiter-a@', 'waiter-b@']);
    } finally {
      console.warn = warn;
    }
  });

  it('gives the turn only once the holder can start it', async () => {
    await auditedHolder();
    queueWaiter();
    await ticks(3);
    await finish('holder', 'The other card goes first.\nWORKFLOW_RESULT: needs_follow_up');
    let turns = turnsOf('holder').length;
    service.updateWorkItem({ cardId: 'holder', patch: { blockers: ['No access.'] } }, PERSON);
    clock += 2 * 3_600_000;
    await ticks(3);
    assert.deepEqual(fileNotices(), []);
    assert.match(cardOf('waiter').metadata.stoppedSince.reason, /No access\./, 'the stop stays visible');
    service.updateWorkItem({ cardId: 'holder', patch: { blockers: [] } }, PERSON);
    await ticks(3);
    assert.equal(fileNotices().length, 1);
    assert.equal(turnsOf('holder').length, turns + 1);
  });

  it('tells each of two stopped holders once for each waiting card', async () => {
    await auditedHolder();
    await finish('holder', 'The other card goes first.\nWORKFLOW_RESULT: needs_follow_up');
    await auditedHolder('second', 'src/b.js');
    queueWaiter();
    let noticesOf = id => (cardOf(id).metadata.returns ?? []).filter(event => event.eventId?.startsWith('file-claims-stop:')).length;
    let settle = async () => {
      for (let round = 0; round < 6; round += 1) {
        for (let id of ['holder', 'second']) {
          if (runOf(id).status === 'running') await finish(id, 'Nothing new.\nWORKFLOW_RESULT: needs_follow_up');
        }
        clock += 2 * 3_600_000;
        await ticks(3);
      }
    };
    await settle();
    assert.deepEqual([noticesOf('holder'), noticesOf('second')], [1, 1]);
    queueWaiter('waiter-late');
    await settle();
    assert.deepEqual([noticesOf('holder'), noticesOf('second')], [2, 2], 'only the new waiting card is news');
  });

  it('adds no run and no transition for a repeated refusal', async () => {
    await auditedHolder();
    queueWaiter();
    await ticks(1);
    let history = () => [
      runsOf('waiter'),
      Object.values(stateGraph.get('workflowTransitions')).filter(event => event.cardId === 'waiter'),
    ];
    let before = history();
    await ticks(5);
    assert.deepEqual(history(), before);
  });
});
