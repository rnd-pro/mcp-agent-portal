import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import * as worktreeModule from '../../src/node/workflow-worktree.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

// A worktree is removed only when it holds no work: a dirty or unmerged worktree is kept, and the card records where
// its work is. The real git module backs these tests, so a removal that would discard work is observable on disk.
const GIT_IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];

describe('removing a worktree keeps work that is not merged', () => {
  let tmpDir;
  let repoRoot;
  let worktreeRoot;

  function git(cwd, args) {
    return execFileSync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
  }

  async function provision(cardId) {
    let wt = await worktreeModule.provisionWorktree({ repoRoot, worktreeRoot, cardId });
    assert.equal(wt.ok, true, wt.error);
    return wt;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-safety-'));
    repoRoot = path.join(tmpDir, 'repo');
    worktreeRoot = path.join(tmpDir, 'worktrees');
    fs.mkdirSync(repoRoot);
    git(repoRoot, ['init', '-q', '-b', 'main']);
    git(repoRoot, ['commit', '-q', '--allow-empty', '-m', 'init']);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps a worktree with uncommitted changes and names the work', async () => {
    let wt = await provision('dirty-card');
    fs.writeFileSync(path.join(wt.path, 'notes.txt'), 'unsaved work\n');

    let result = await worktreeModule.removeWorktree({ repoRoot, worktreePath: wt.path, branch: wt.branch, baseRef: wt.baseRef });

    assert.equal(result.kept, true);
    assert.equal(result.removed, false);
    assert.equal(result.code, 'uncommitted');
    assert.equal(result.path, wt.path);
    assert.equal(fs.readFileSync(path.join(wt.path, 'notes.txt'), 'utf8'), 'unsaved work\n', 'the file is intact');
    assert.match(git(repoRoot, ['branch', '--list', wt.branch]), /agent-portal\/dirty-card/, 'the branch is kept');
  });

  it('keeps a clean worktree whose branch holds commits the base does not have', async () => {
    let wt = await provision('unmerged-card');
    fs.writeFileSync(path.join(wt.path, 'change.txt'), 'committed but not merged\n');
    git(wt.path, ['add', 'change.txt']);
    git(wt.path, ['commit', '-q', '-m', 'feat: change']);

    let result = await worktreeModule.removeWorktree({ repoRoot, worktreePath: wt.path, branch: wt.branch, baseRef: wt.baseRef });

    assert.equal(result.kept, true);
    assert.equal(result.code, 'unmerged');
    assert.equal(fs.existsSync(wt.path), true, 'the worktree is kept');
  });

  it('removes a clean worktree whose branch is fully merged into the base', async () => {
    let wt = await provision('merged-card');

    let result = await worktreeModule.removeWorktree({ repoRoot, worktreePath: wt.path, branch: wt.branch, baseRef: wt.baseRef });

    assert.equal(result.kept, false);
    assert.equal(result.removed, true);
    assert.equal(fs.existsSync(wt.path), false, 'the clean worktree is removed');
    assert.match(git(repoRoot, ['branch', '--list', wt.branch]), /agent-portal\/merged-card/, 'the branch is kept');
  });

  it('leaves a checkout alone after the user switched its branch', async () => {
    let wt = await provision('switched-card');
    git(wt.path, ['switch', '-q', '-c', 'user-work']);
    let result = await worktreeModule.removeWorktree({
      repoRoot, worktreePath: wt.path, branch: wt.branch, baseRef: wt.baseRef,
    });
    assert.equal(result.code, 'branch');
    assert.equal(git(wt.path, ['branch', '--show-current']), 'user-work');
  });

  it('the reaper keeps a dirty orphan worktree and reports it instead of removing it', async () => {
    let wt = await provision('orphan-card');
    fs.writeFileSync(path.join(wt.path, 'orphan.txt'), 'work of a deleted card\n');
    let retained = [];

    let removed = await worktreeModule.reapOrphanWorktrees({
      repoRoot,
      worktreeRoot,
      liveCardIds: new Set(),
      onRetained: entry => retained.push(entry),
    });

    assert.deepEqual(removed, []);
    assert.equal(retained.length, 1);
    assert.equal(retained[0].cardId, 'orphan-card');
    assert.equal(retained[0].code, 'uncommitted');
    assert.equal(fs.readFileSync(path.join(wt.path, 'orphan.txt'), 'utf8'), 'work of a deleted card\n');
  });
});

describe('the board keeps the worktree of a terminal card that holds work', () => {
  let tmpDir;
  let sg;
  let service;
  let repoRoot;
  let worktreeRoot;
  let clock;
  let examined;
  let beforeRemoval;

  function git(cwd, args) {
    return execFileSync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
  }

  function createService() {
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock,
      makeId: prefix => `${prefix}-test`,
      projectRoot: repoRoot,
      worktreeRoot,
      worktreeOwner: 'board-test',
      proxyManager: {
        requestFromChild: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      worktreeOps: {
        isGitRepo: worktreeModule.isGitRepo,
        provisionWorktree: worktreeModule.provisionWorktree,
        removeWorktree: (args) => {
          examined.push(args.worktreePath);
          beforeRemoval?.();
          return worktreeModule.removeWorktree(args);
        },
        reapOrphanWorktrees: worktreeModule.reapOrphanWorktrees,
        branchAheadOfBase: worktreeModule.branchAheadOfBase,
      },
    });
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' });
  }

  // A finished card whose isolated worktree is provisioned for real, with `dirty` deciding whether it holds work.
  async function plantCard(id, { dirty = false, owner = 'board-test', columnId = 'rejected', metadata = {} } = {}) {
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
    let wt = await worktreeModule.provisionWorktree({ repoRoot, worktreeRoot, cardId: id, owner });
    assert.equal(wt.ok, true, wt.error);
    if (dirty) fs.writeFileSync(path.join(wt.path, 'unsaved.txt'), 'the only copy of this work\n');
    let card = service.getCard(id);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          columnId,
          lifecycle: 'idle',
          metadata: {
            ...card.metadata,
            ...metadata,
            worktree: { path: wt.path, branch: wt.branch, baseRef: wt.baseRef, baseSha: wt.baseSha, repoRoot },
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
        },
      },
    ], 'test:plant-rejected');
    return wt;
  }

  function drive() {
    return service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-board-'));
    repoRoot = path.join(tmpDir, 'repo');
    worktreeRoot = path.join(tmpDir, 'worktrees');
    fs.mkdirSync(repoRoot);
    git(repoRoot, ['init', '-q', '-b', 'main']);
    git(repoRoot, ['commit', '-q', '--allow-empty', '-m', 'init']);
    clock = 1000;
    examined = [];
    beforeRemoval = null;
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    createService();
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps the dirty worktree of a rejected card, records where the work is, and records it once', async () => {
    let wt = await plantCard('rejected-dirty', { dirty: true });

    await drive();

    assert.equal(fs.readFileSync(path.join(wt.path, 'unsaved.txt'), 'utf8'), 'the only copy of this work\n');
    let metadata = service.getCard('rejected-dirty').metadata;
    assert.equal(metadata.worktree.path, wt.path, 'the card keeps its worktree pointer');
    assert.equal(metadata.worktree.retained.code, 'uncommitted');
    assert.equal(metadata.worktree.retained.path, wt.path);
    let returns = metadata.returns.filter(event => event.eventId === 'worktree-retained:uncommitted');
    assert.equal(returns.length, 1);
    assert.match(returns[0].detail, /The work stays at /);

    await drive();

    assert.equal(service.getCard('rejected-dirty').metadata.returns.filter(event => event.eventId === 'worktree-retained:uncommitted').length, 1,
      'a repeated pass does not repeat the record');
  });

  it('removes the clean merged worktree of a rejected card and clears its pointer', async () => {
    let wt = await plantCard('rejected-clean', { dirty: false });

    await drive();

    assert.equal(fs.existsSync(wt.path), false, 'the clean worktree is removed');
    assert.equal(service.getCard('rejected-clean').metadata.worktree, undefined, 'the pointer is cleared');
  });

  it('examines a kept worktree again only after a while, and an unfinished card never', async () => {
    let kept = await plantCard('rejected-dirty', { dirty: true });
    let open = await plantCard('open', { dirty: false });
    sg.merge('workflowCards/open', { columnId: 'in-progress' }, 'test');
    await drive();
    await drive();
    assert.deepEqual(examined, [kept.path]);
    fs.rmSync(path.join(kept.path, 'unsaved.txt'));
    clock += 10 * 60_000;
    await drive();
    assert.deepEqual(examined, [kept.path, kept.path]);
    assert.equal(fs.existsSync(kept.path), false, 'it is removed once it holds nothing');
    assert.ok(fs.existsSync(open.path));
  });

  it('goes on to the next worktree after one of a deleted card that holds work', async () => {
    let paths = [];
    for (let cardId of ['deleted-a', 'deleted-b']) {
      let made = await worktreeModule.provisionWorktree({ repoRoot, worktreeRoot, cardId, owner: 'board-test' });
      paths.push(made.path);
    }
    fs.writeFileSync(path.join(paths[0], 'unsaved.txt'), 'work of a deleted card');
    await drive();
    assert.deepEqual(paths.map(item => fs.existsSync(item)), [true, false]);
  });

  // The base repo gets a remote that has `main` as it is now.
  function publishMain() {
    if (!git(repoRoot, ['remote'])) {
      git(tmpDir, ['init', '-q', '--bare', '-b', 'main', 'remote.git']);
      git(repoRoot, ['remote', 'add', 'origin', path.join(tmpDir, 'remote.git')]);
    }
    git(repoRoot, ['push', '-q', 'origin', 'main']);
  }

  function commitWork(wt) {
    fs.writeFileSync(path.join(wt.path, 'work.js'), 'export {};\n');
    git(wt.path, ['add', 'work.js']);
    git(wt.path, ['commit', '-q', '-m', 'feat: work']);
  }

  async function driveLater() {
    clock += 10 * 60_000;
    await drive();
  }

  it('removes the worktree of a done card once the fetched base has its commits, and keeps the branch', async () => {
    publishMain();
    let wt = await plantCard('done-card', { columnId: 'done', metadata: { commitDecision: { artifactRevision: 'rev-1' } } });
    commitWork(wt);
    await drive();
    assert.equal(service.getCard('done-card').metadata.worktree.retained.code, 'unmerged');
    assert.equal(service.getCard('done-card').metadata.returns, undefined, 'a closed task is not woken');
    git(repoRoot, ['merge', '-q', '--no-ff', '-m', 'merge', wt.branch]);
    await driveLater();
    assert.ok(fs.existsSync(wt.path), 'a merge that only this checkout has is not published');
    publishMain();
    await driveLater();
    assert.equal(fs.existsSync(wt.path), false);
    assert.equal(service.getCard('done-card').metadata.worktree, undefined);
    assert.equal(service.getCard('done-card').metadata.releasedArtifactRevision, 'rev-1');
    assert.ok(git(repoRoot, ['rev-parse', '--verify', wt.branch]));
  });

  it('keeps the worktree of a done card without a check while its task is open or a run is active', async () => {
    publishMain();
    let root = await plantCard('root', { columnId: 'in-progress' });
    let child = await plantCard('child', { columnId: 'done', metadata: { rootCardId: 'root' } });
    let orphan = await plantCard('no-root', { columnId: 'done', metadata: { rootCardId: 'gone' } });
    let busy = await plantCard('busy', { columnId: 'done' });
    sg.merge('workflowRuns/run-busy', { status: 'running' }, 'test');
    await drive();
    assert.deepEqual(examined, []);
    sg.merge('workflowCards/root', { columnId: 'done' }, 'test');
    await drive();
    assert.deepEqual([root, child, orphan, busy].map(wt => fs.existsSync(wt.path)), [false, false, true, true]);
  });

  it('keeps the worktree of a done card with result files that were not kept, or with ignored files', async () => {
    publishMain();
    fs.appendFileSync(path.join(repoRoot, '.git/info/exclude'), 'tmp/\n');
    let declared = await plantCard('declared', { columnId: 'done', metadata: { outputs: { paths: ['tmp/report.md'] } } });
    let ignored = await plantCard('ignored', { columnId: 'done' });
    fs.mkdirSync(path.join(ignored.path, 'tmp'));
    fs.writeFileSync(path.join(ignored.path, 'tmp/report.md'), 'result');
    await drive();
    assert.deepEqual(examined, [ignored.path]);
    assert.ok(fs.existsSync(declared.path));
    assert.equal(service.getCard('ignored').metadata.worktree.retained.code, 'ignored_files');
  });

  it('keeps the worktree when the card is reopened during the checks', async () => {
    publishMain();
    let wt = await plantCard('reopened', { columnId: 'done' });
    beforeRemoval = () => sg.merge('workflowCards/reopened', { columnId: 'in-progress' }, 'test');
    await drive();
    assert.ok(fs.existsSync(wt.path));
    assert.equal(service.getCard('reopened').metadata.worktree.path, wt.path);
    assert.equal(service.getCard('reopened').metadata.worktree.retained, undefined, 'an open card gets no note');
  });

  it('never removes the folder of kept result files or anything in it', async () => {
    let managedRoot = worktreeModule.cardWorktreeRoot(repoRoot);
    let evidence = path.join(managedRoot, 'evidence');
    let report = path.join(worktreeModule.cardEvidenceDir(repoRoot, 'deleted-card'), 'tmp/report.md');
    fs.mkdirSync(path.dirname(report), { recursive: true });
    fs.writeFileSync(report, 'result');
    // A checkout in the folder, clean and merged, on a card branch of this installation, whose card does not exist.
    let inside = await worktreeModule.provisionWorktree({
      repoRoot, worktreeRoot: evidence, cardId: 'nested-card', owner: 'board-test',
    });
    let orphan = await worktreeModule.provisionWorktree({
      repoRoot, worktreeRoot: managedRoot, cardId: 'deleted-card', owner: 'board-test',
    });
    let kept = [];
    let reaped = await worktreeModule.reapOrphanWorktrees({
      repoRoot, worktreeRoot: managedRoot, liveCardIds: [], owner: 'board-test', onRetained: entry => kept.push(entry.code),
    });
    assert.deepEqual(reaped.map(entry => entry.path), [orphan.path]);
    assert.deepEqual(kept, ['evidence']);
    assert.ok(fs.existsSync(inside.path));
    assert.equal(fs.readFileSync(report, 'utf8'), 'result');
  });

  it('keeps a worktree that holds worktrees or result files of other cards', async () => {
    let wt = await plantCard('host', {});
    let report = path.join(worktreeModule.cardEvidenceDir(wt.path, 'guest'), 'report.md');
    fs.mkdirSync(path.dirname(report), { recursive: true });
    fs.writeFileSync(report, 'result');
    fs.appendFileSync(path.join(repoRoot, '.git/info/exclude'), '.agent-portal-worktrees/\n');
    await drive();
    assert.equal(service.getCard('host').metadata.worktree.retained.code, 'nested');
    assert.equal(fs.readFileSync(report, 'utf8'), 'result');
  });

  it('cannot adopt or remove another installation’s checkout via the card record', async () => {
    let id = 'foreign-card';
    let wt = await plantCard(id, { dirty: false, owner: 'other-board' });
    let reuse = await worktreeModule.provisionWorktree({
      repoRoot, worktreeRoot, cardId: id, owner: 'board-test',
    });
    assert.equal(reuse.ok, false);
    await drive();
    assert.equal(service.getCard(id).metadata.worktree.retained.code, 'ownership');
    assert.equal(await worktreeModule.readWorktreeOwner(wt.path), 'other-board');
  });
});
