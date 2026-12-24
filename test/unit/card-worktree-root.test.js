import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { artifactFileFacts, artifactRoots } from '../../src/node/artifacts/artifact-files.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { cardWorktreeRoot, provisionWorktree, reapOrphanWorktrees, removeWorktree } from '../../src/node/workflow-worktree.js';

const GIT_IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];
const OWNER = 'board-test';

function git(cwd, ...args) {
  return execFileSync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
}

function createRepository(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

let projectsRoot;
let repoRoot;
let managed;

function setUp() {
  // Git reports real paths, and the system temp folder may be a link.
  projectsRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'card-root-')));
  repoRoot = createRepository(path.join(projectsRoot, 'shop'));
  managed = path.join(projectsRoot, '.agent-workspaces/worktrees');
}

function provision(cardId, options = {}) {
  return provisionWorktree({
    repoRoot, worktreeRoot: cardWorktreeRoot(repoRoot), cardId, owner: OWNER, projectsRoot, ...options,
  });
}

describe('card copies in the managed worktree root', () => {
  beforeEach(setUp);

  afterEach(() => {
    fs.rmSync(projectsRoot, { recursive: true, force: true });
  });

  it('creates a copy below the project and the card, linked to the base checkout', async () => {
    fs.mkdirSync(path.join(repoRoot, 'node_modules/left-pad'), { recursive: true });
    let wt = await provision('card-1');
    assert.equal(wt.ok, true, wt.error);
    assert.equal(wt.path, path.join(managed, 'shop/card-1'));
    assert.equal(fs.realpathSync(path.join(wt.path, 'node_modules')), path.join(repoRoot, 'node_modules'));
    assert.equal(fs.existsSync(cardWorktreeRoot(repoRoot)), false);
    assert.equal((await provision('card-1')).reused, true);
  });

  it('names the project after the main checkout when the base is another checkout of it', async () => {
    let base = path.join(projectsRoot, 'shop-release');
    git(repoRoot, 'worktree', 'add', '-q', '-b', 'release', base);
    let wt = await provision('card-1', { repoRoot: base });
    assert.equal(wt.path, path.join(managed, 'shop/card-1'));
    assert.equal(wt.baseRef, 'release');
  });

  it('keeps a copy in the repository where it is, and one in the managed root after the setting is gone', async () => {
    let old = await provision('old', { projectsRoot: null });
    assert.equal(old.path, path.join(cardWorktreeRoot(repoRoot), 'old'));
    let resumed = await provision('old');
    assert.equal(resumed.reused, true);
    assert.equal(resumed.path, old.path);

    let made = await provision('new');
    let rolledBack = await provision('new', { projectsRoot: null });
    assert.equal(rolledBack.reused, true);
    assert.equal(rolledBack.path, made.path);
  });

  it('does not start a second copy when the known one is on another branch', async () => {
    let old = await provision('old', { projectsRoot: null });
    git(old.path, 'checkout', '-q', '--detach');
    assert.match((await provision('old')).error, /expected agent-portal\/old/);

    let made = await provision('new');
    git(made.path, 'checkout', '-q', '--detach');
    assert.match((await provision('new', { projectsRoot: null, recordedPath: made.path })).error, /expected agent-portal\/new/);
  });

  it('keeps unsafe and long ids inside the project folder and apart from each other', async () => {
    let long = 'x'.repeat(140);
    let ids = ['../escape', '..', '_a/b', '_a b', `${long}1`, `${long}2`];
    let paths = [];
    for (let id of ids) {
      let wt = await provision(id, { branchPrefix: `cards/${paths.length}` });
      assert.equal(wt.ok, true, wt.error);
      assert.equal(path.dirname(wt.path), path.join(managed, 'shop'));
      paths.push(wt.path);
    }
    assert.equal(new Set(paths).size, ids.length);
  });

  for (let link of ['.agent-workspaces', '.agent-workspaces/worktrees', '.agent-workspaces/worktrees/shop', '.agent-workspaces/worktrees/shop/card-1']) {
    it(`refuses to create a copy through a link at ${link}`, async () => {
      let elsewhere = path.join(projectsRoot, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.mkdirSync(path.dirname(path.join(projectsRoot, link)), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(projectsRoot, link));
      let wt = await provision('card-1');
      assert.equal(wt.ok, false);
      assert.match(wt.error, /link|already exists/);
      assert.deepEqual(fs.readdirSync(elsewhere), []);
    });
  }

  it('refuses a copy whose folder was replaced by a link to the copy of another card', async () => {
    let mine = await provision('mine');
    let other = await provision('other');
    fs.renameSync(mine.path, path.join(projectsRoot, 'moved'));
    fs.symlinkSync(other.path, mine.path);
    let again = await provision('mine');
    assert.equal(again.ok, false);
    assert.match(again.error, /is not the checkout of agent-portal\/mine/);
  });

  it('refuses a root that is not there instead of using another place', async () => {
    let wt = await provision('card-1', { projectsRoot: path.join(projectsRoot, 'gone') });
    assert.equal(wt.ok, false);
    assert.equal(fs.existsSync(path.join(projectsRoot, 'gone')), false);
    assert.equal(fs.existsSync(cardWorktreeRoot(repoRoot)), false);
  });

  it('sweeps deleted cards of this project in both places and leaves other projects alone', async () => {
    let neighbour = createRepository(path.join(projectsRoot, 'cafe'));
    let foreign = await provision('foreign', { repoRoot: neighbour, worktreeRoot: cardWorktreeRoot(neighbour) });
    let old = await provision('old', { projectsRoot: null });
    let made = await provision('new');
    let live = await provision('live');
    let theirs = await provision('theirs', { owner: 'other-board' });
    let byHand = path.join(projectsRoot, 'by-hand');
    git(repoRoot, 'worktree', 'add', '-q', '-b', 'agent-portal/by-hand', byHand);
    let sweep = projectsRoots => reapOrphanWorktrees({
      repoRoot,
      worktreeRoot: cardWorktreeRoot(repoRoot),
      projectsRoots,
      isLive: cardId => cardId === 'live',
      owner: OWNER,
      reapUnmarked: true,
    });
    assert.deepEqual((await sweep([])).map(entry => entry.path), [old.path]);
    assert.deepEqual((await sweep([projectsRoot])).map(entry => entry.path), [made.path]);
    assert.deepEqual([foreign.path, live.path, theirs.path, byHand].map(item => fs.existsSync(item)), [true, true, true, true]);
  });

  it('checks out submodules from the base checkout', async () => {
    let library = createRepository(path.join(projectsRoot, 'library'));
    fs.writeFileSync(path.join(library, 'index.js'), 'export {};\n');
    git(library, 'add', 'index.js');
    git(library, 'commit', '-q', '-m', 'feat: library');
    git(repoRoot, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'packages/library');
    git(repoRoot, 'commit', '-q', '-m', 'chore: add library');
    let wt = await provision('card-1');
    let copy = path.join(wt.path, 'packages/library');
    assert.ok(fs.existsSync(path.join(copy, 'index.js')));
    assert.equal(git(copy, 'config', 'remote.origin.url'), path.join(repoRoot, 'packages/library'));
    assert.equal(git(wt.path, 'status', '--porcelain'), '');
  });

  it('removes a clean copy and keeps one with work', async () => {
    let clean = await provision('clean');
    let dirty = await provision('dirty');
    fs.writeFileSync(path.join(dirty.path, 'unsaved.txt'), 'work');
    let remove = wt => removeWorktree({ repoRoot, worktreePath: wt.path, branch: wt.branch, baseRef: wt.baseRef, owner: OWNER });
    assert.equal((await remove(clean)).removed, true);
    assert.equal((await remove(dirty)).code, 'uncommitted');
  });
});

describe('the board with a configured workspace root', () => {
  let sg;
  let service;

  beforeEach(() => {
    setUp();
    let state = path.join(projectsRoot, 'state');
    sg = new StateGraph({
      snapshotPath: path.join(state, 'state.json'),
      walPath: path.join(state, 'state.wal'),
      chatsDir: path.join(state, 'chats'),
    });
    service = createWorkflowBoardService({
      stateGraph: sg,
      projectRoot: repoRoot,
      worktreeOwner: OWNER,
      defaultPrincipal: humanPrincipal('test'),
    });
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(projectsRoot, { recursive: true, force: true });
  });

  function configure(roots) {
    sg.setSettings({ workspaceLifecycle: { roots } }, 'test');
  }

  function addCard(id, columnId, metadata = {}) {
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    });
    let card = service.getCard(id);
    sg.merge(`workflowCards/${id}`, { columnId, metadata: { ...card.metadata, ...metadata } }, 'test');
  }

  function pointer(wt, base = repoRoot) {
    return {
      worktree: {
        path: wt.path,
        branch: wt.branch,
        baseRef: wt.baseRef,
        baseSha: wt.baseSha,
        repoRoot: base,
      },
    };
  }

  function drive() {
    return service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });
  }

  it('sweeps the managed copy of a deleted card and keeps the one of an open card, also with a shortened name', async () => {
    configure([projectsRoot]);
    let long = `tracker-codex-${'x'.repeat(140)}`;
    let copies = [await provision('deleted'), await provision('open'), await provision(long)];
    addCard('open', 'in-progress');
    addCard(long, 'in-progress');
    await drive();
    assert.deepEqual(copies.map(wt => fs.existsSync(wt.path)), [false, true, true]);
  });

  it('keeps the managed copy of a finished card while it is the base repository of another card', async () => {
    configure([projectsRoot]);
    let host = await provision('host');
    let guest = await provision('guest', { repoRoot: host.path, worktreeRoot: cardWorktreeRoot(host.path) });
    addCard('host', 'rejected', pointer(host));
    addCard('guest', 'in-progress', pointer(guest, host.path));
    await drive();
    assert.ok(fs.existsSync(host.path));
    sg.merge('workflowCards/guest', { metadata: { ...service.getCard('guest').metadata, worktree: null } }, 'test');
    await drive();
    assert.equal(fs.existsSync(host.path), false);
  });

  // The folder is named the way a project may have recorded it.
  let baseNames = {
    'a trailing slash': dir => `${dir}/`,
    'a link': (dir) => {
      fs.symlinkSync(projectsRoot, path.join(projectsRoot, 'linked'));
      return path.join(projectsRoot, 'linked', path.relative(projectsRoot, dir));
    },
    'a subfolder': (dir) => {
      fs.mkdirSync(path.join(dir, 'packages'));
      return path.join(dir, 'packages');
    },
  };
  for (let [name, nameOf] of Object.entries(baseNames)) {
    it(`keeps the copy another card has as its base when that is named by ${name}`, async () => {
      configure([projectsRoot]);
      let host = await provision('host');
      let base = nameOf(host.path);
      let guest = await provision('guest', { repoRoot: base });
      assert.equal(guest.ok, true, guest.error);
      addCard('host', 'rejected', pointer(host));
      addCard('guest', 'in-progress', pointer(guest, base));
      await drive();
      assert.ok(fs.existsSync(host.path));
    });
  }

  it('keeps the copy of a deleted card while it is the base repository of another card', async () => {
    configure([projectsRoot]);
    let host = await provision('host');
    let guest = await provision('guest', { repoRoot: host.path });
    addCard('guest', 'in-progress', pointer(guest, host.path));
    await drive();
    assert.ok(fs.existsSync(host.path));
  });

  it('lists a declared file of a managed copy, and nothing outside the managed folder', async () => {
    let wt = await provision('card-1');
    fs.writeFileSync(path.join(wt.path, 'report.md'), 'result');
    fs.writeFileSync(path.join(repoRoot, 'secret.md'), 'private');
    configure([projectsRoot]);
    let roots = artifactRoots({ stateGraph: sg, projectRoot: repoRoot });
    assert.equal((await artifactFileFacts({ dir: wt.path, path: 'report.md' }, roots))?.size, 6);
    assert.equal(await artifactFileFacts({ dir: repoRoot, path: 'secret.md' }, roots), null);
  });
});
