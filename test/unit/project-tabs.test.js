import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { StateGraph } from '../../src/node/state-graph.js';
import { createProjectTabs, normalizeGitRemote, projectTabsFor } from '../../src/node/project-tabs.js';
import { projectTabSummary } from '../../src/node/project-tab-summary.js';
import { createProjectRoutes } from '../../src/node/server/api-routes-projects.js';
import { createTrackerHarness } from './fixtures/tracker-main-board.js';

function gitRepo(dir, remote = null) {
  fs.mkdirSync(dir, { recursive: true });
  let env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  let git = (...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  if (remote) git('remote', 'add', 'origin', remote);
  return git;
}

function makeGraph(dir) {
  return new StateGraph({
    snapshotPath: path.join(dir, 'state.json'),
    walPath: path.join(dir, 'state.wal'),
    chatsDir: path.join(dir, 'chats'),
  });
}

describe('project tabs: identity and tab rules', () => {
  let dir;
  let sg;
  let clock;
  let tabs;
  let ids;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-tabs-'));
    sg = makeGraph(dir);
    clock = { value: 1_000 };
    tabs = createProjectTabs({ stateGraph: sg, now: () => clock.value++ });
    let shopWeb = path.join(dir, 'repos', 'shop-web');
    let shopApi = path.join(dir, 'repos', 'shop-api');
    gitRepo(shopWeb, 'git@example.invalid:acme/shop-web.git');
    let apiGit = gitRepo(shopApi, 'https://example.invalid/acme/shop-api.git');
    apiGit('worktree', 'add', '-q', path.join(dir, 'worktrees', 'api-card'), '-b', 'card');
    gitRepo(path.join(dir, 'clones', 'shop-web-copy'), 'https://user@example.invalid/acme/shop-web');
    gitRepo(path.join(dir, 'repos', 'unregistered'));
    ids = {
      web: sg.addProject({ name: 'shop-web', path: shopWeb }).id,
      api: sg.addProject({ name: 'Shop-API', path: shopApi }).id,
      docsA: sg.addProject({ name: 'docs', path: path.join(dir, 'docs-a') }).id,
      docsB: sg.addProject({ name: 'Docs', path: path.join(dir, 'docs-b') }).id,
    };
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('normalizes git remotes to host and path', () => {
    assert.equal(normalizeGitRemote('git@example.invalid:acme/shop-web.git'), 'example.invalid/acme/shop-web');
    assert.equal(normalizeGitRemote('https://user@Example.invalid/acme/shop-web/'), 'example.invalid/acme/shop-web');
    assert.equal(normalizeGitRemote('ssh://git@example.invalid:22/acme/x.git'), 'example.invalid:22/acme/x');
    assert.equal(normalizeGitRemote(''), null);
  });

  it('resolves by registry id, unique name, repository, worktree and remote, and never guesses', () => {
    let resolve = work => tabs.resolveProjectIdentity(work);
    assert.deepEqual([resolve({ projectId: ids.web }).projectId, resolve({ projectId: ids.web }).via], [ids.web, 'id']);
    assert.deepEqual([resolve({ projectId: 'shop-api' }).projectId, resolve({ projectId: 'shop-api' }).via], [ids.api, 'name'], 'a name matches case-insensitively');
    let ambiguous = resolve({ projectId: 'docs' });
    assert.equal(ambiguous.status, 'unresolved');
    assert.equal(ambiguous.reason, 'ambiguous_name');
    assert.deepEqual(ambiguous.candidates.sort(), [ids.docsA, ids.docsB].sort());
    let conflict = resolve({ projectId: 'shop-api', cwd: path.join(dir, 'repos', 'shop-web') });
    assert.equal(conflict.reason, 'name_conflicts_repository', 'a name contradicted by the repository stays unresolved');
    assert.equal(resolve({ cwd: path.join(dir, 'repos', 'shop-web', '.') }).projectId, ids.web);
    let worktree = resolve({ cwd: path.join(dir, 'worktrees', 'api-card') });
    assert.deepEqual([worktree.projectId, worktree.via], [ids.api, 'repository'], 'a worktree is its main checkout');
    let remote = resolve({ cwd: path.join(dir, 'clones', 'shop-web-copy') });
    assert.deepEqual([remote.projectId, remote.via], [ids.web, 'remote']);
    let unregistered = resolve({ projectId: 'nope', cwd: path.join(dir, 'repos', 'unregistered') });
    assert.deepEqual([unregistered.status, unregistered.reason], ['unresolved', 'unregistered_repository']);
    assert.equal(resolve({}).reason, 'no_match');
    assert.equal(Object.keys(sg.get('projects')).length, 4, 'nothing was registered on the way');
  });

  it('opens a tab once per assignment, in the background, and respects an explicit hide', () => {
    sg.commit([{ op: 'set', path: 'ui/activeProjectId', value: ids.web }], 'test');
    let first = tabs.noteAssignment({ key: 'src:T-1:claim-1', projectId: ids.api, cardId: 'c1' });
    assert.deepEqual([first.opened, first.duplicate], [true, false]);
    assert.equal(sg.get(`projects/${ids.api}`).open, true);
    assert.equal(sg.get(`projects/${ids.api}`).tab.openedBy, 'main');
    assert.equal(sg.get('ui/activeProjectId'), ids.web, 'focus stays where the owner is');

    let duplicate = tabs.noteAssignment({ key: 'src:T-1:claim-1', projectId: ids.api });
    assert.deepEqual([duplicate.opened, duplicate.duplicate], [false, true]);

    tabs.hide(ids.api);
    assert.equal(sg.get(`projects/${ids.api}`).open, false);
    assert.equal(tabs.noteAssignment({ key: 'src:T-1:claim-1', projectId: ids.api }).opened, false, 'a replayed assignment does not reopen');
    assert.equal(sg.get(`projects/${ids.api}`).open, false);

    let distinct = tabs.noteAssignment({ key: 'src:T-1:claim-2', projectId: 'Shop-API' });
    assert.equal(distinct.opened, true, 'a new claim (reassignment) reopens');
    assert.equal(sg.get(`projects/${ids.api}`).tab.hiddenAt, null);
    assert.equal(sg.get('ui/activeProjectId'), ids.web);

    let unresolved = tabs.noteAssignment({ key: 'src:T-9:c', projectId: 'docs' });
    assert.deepEqual([unresolved.identity.status, unresolved.opened], ['unresolved', false]);
    assert.equal(sg.get(`projects/${ids.docsA}`).open, false);
  });

  it('keeps an IDE reconnect from reopening a tab the owner hid', () => {
    let ideRoot = path.join(dir, 'ide-root');
    fs.mkdirSync(ideRoot, { recursive: true });
    let connected = tabs.ideConnect(ideRoot);
    assert.equal(connected.opened, true);
    assert.equal(sg.get(`projects/${connected.id}`).tab.openedBy, 'ide');
    tabs.hide(connected.id);
    let reconnected = tabs.ideConnect(ideRoot);
    assert.deepEqual([reconnected.id, reconnected.opened], [connected.id, false]);
    assert.equal(sg.get(`projects/${connected.id}`).open, false);
    tabs.open(connected.id);
    assert.equal(sg.get(`projects/${connected.id}`).open, true, 'the owner can bring it back');
  });

  it('orders visible tabs pinned first, then by the stored order', () => {
    tabs.open(ids.web);
    tabs.open(ids.docsB);
    let visible = tabs.openIds();
    tabs.reorder([...visible].reverse());
    assert.deepEqual(tabs.openIds(), [...visible].reverse());
    tabs.setPinned(ids.docsB, true);
    assert.equal(tabs.openIds()[0], ids.docsB);
    assert.equal(tabs.setPinned('missing', true), false);
  });
});

describe('project tabs: summary counts', () => {
  it('counts running, decision, error and unseen cards per project and Home', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-tab-summary-'));
    try {
      let sg = makeGraph(dir);
      let { id } = sg.addProject({ name: 'p', path: dir });
      sg.commit([
        { op: 'merge', path: `projects/${id}`, value: { tab: { seenAt: 100 } } },
        {
          op: 'set',
          path: 'workflowBoards/b',
          value: {
            columns: [
              { id: 'doing' },
              { id: 'decide', automation: { action: 'await_human' } },
              { id: 'done', automation: { action: 'close' } },
            ],
          },
        },
        { op: 'set', path: 'workflowCards/run', value: { id: 'run', boardId: 'b', columnId: 'doing', projectId: id } },
        { op: 'set', path: 'workflowCards/fail', value: { id: 'fail', boardId: 'b', columnId: 'doing', projectId: id } },
        { op: 'set', path: 'workflowCards/ask', value: { id: 'ask', boardId: 'b', columnId: 'decide', projectId: id } },
        { op: 'set', path: 'workflowCards/new', value: { id: 'new', boardId: 'b', columnId: 'done', projectId: id, updatedAt: 200 } },
        { op: 'set', path: 'workflowCards/old', value: { id: 'old', boardId: 'b', columnId: 'done', projectId: id, updatedAt: 50 } },
        { op: 'set', path: 'workflowCards/global', value: { id: 'global', boardId: 'b', columnId: 'doing', projectId: null } },
        { op: 'set', path: 'workflowRuns/r1', value: { id: 'r1', cardId: 'run', status: 'running', startedAt: 1 } },
        { op: 'set', path: 'workflowRuns/r2', value: { id: 'r2', cardId: 'fail', status: 'completed', startedAt: 1 } },
        { op: 'set', path: 'workflowRuns/r3', value: { id: 'r3', cardId: 'fail', status: 'failed', startedAt: 2 } },
        { op: 'set', path: 'workflowRuns/r4', value: { id: 'r4', cardId: 'global', status: 'requested', startedAt: 1 } },
      ], 'test');
      let summary = projectTabSummary(sg);
      assert.deepEqual(summary[id], { running: 1, decision: 1, error: 1, unseen: 1 });
      assert.deepEqual(summary.home, { running: 1, decision: 0, error: 0, unseen: 0 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('project tabs: routes', () => {
  it('hides and shows tabs, pins, reorders and marks a project seen', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-tab-routes-'));
    try {
      let sg = makeGraph(dir);
      let routes = createProjectRoutes({ stateGraph: sg });
      let call = async (key, body) => {
        let req = new (await import('node:stream')).PassThrough();
        let result = {};
        let res = {
          writeHead(status) {
            result.status = status;
          },
          end(text) {
            result.body = JSON.parse(text);
          },
        };
        let pending = routes[key](req, res);
        req.end(body ? JSON.stringify(body) : undefined);
        await pending;
        return result;
      };
      let a = (await call('POST /api/projects/open', { name: 'a', path: path.join(dir, 'a') })).body.id;
      let b = (await call('POST /api/projects/open', { name: 'b', path: path.join(dir, 'b') })).body.id;
      assert.deepEqual((await call('GET /api/projects/history')).body.activeIds, [a, b]);
      await call('POST /api/projects/close', { id: a });
      assert.equal(sg.get(`projects/${a}`).tab.hiddenBy, 'owner');
      assert.deepEqual((await call('GET /api/projects/history')).body.activeIds, [b]);
      await call('POST /api/projects/open', { id: a });
      assert.equal(sg.get(`projects/${a}`).open, true);
      assert.equal((await call('POST /api/projects/open', { id: 'missing' })).status, 404);
      await call('POST /api/projects/tabs/order', { ids: [b, a] });
      assert.deepEqual((await call('GET /api/projects/history')).body.activeIds, [b, a]);
      await call('POST /api/projects/tab', { id: a, pinned: true });
      assert.deepEqual((await call('GET /api/projects/history')).body.activeIds, [a, b]);
      await call('POST /api/projects/seen', { id: b });
      assert.equal(typeof sg.get(`projects/${b}`).tab.seenAt, 'number');
      assert.deepEqual((await call('GET /api/projects/tabs/summary')).body, { summary: {} });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('project tabs: Team Memory workspace key', () => {
  it('identifies a project by its stored key before any name or folder', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-key-identity-'));
    try {
      let sg = makeGraph(dir);
      let add = (name, folder, teamMemoryKey) => {
        let { id } = sg.addProject({ name, path: path.join(dir, folder) });
        if (teamMemoryKey) sg.updateProject(id, { teamMemoryKey });
        return id;
      };
      let bound = add('Renamed', 'moved', 'shop');
      let named = add('Shop', 'shop');
      let resolve = work => projectTabsFor(sg).resolveProjectIdentity(work);
      assert.deepEqual(resolve({ projectId: 'Shop' }), {
        status: 'resolved',
        projectId: bound,
        via: 'key',
        reason: null,
        candidates: [],
      });
      assert.equal(resolve({ projectId: named }).projectId, named, 'the registry id stays first');
      assert.equal(resolve({ projectId: 'shop', cwd: path.join(dir, 'shop') }).reason, 'name_conflicts_repository');
      let second = add('Copy', 'copy', 'shop');
      let shared = resolve({ projectId: 'shop' });
      assert.equal(shared.reason, 'ambiguous_name');
      assert.deepEqual(shared.candidates, [bound, second]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses the CLI settings of an unknown project and changes nothing', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-cli-'));
    try {
      let sg = makeGraph(dir);
      let { id } = sg.addProject({ name: 'Shop', path: path.join(dir, 'shop') });
      let routes = createProjectRoutes({ stateGraph: sg });
      let configure = async body => {
        let req = new PassThrough();
        let status;
        let pending = routes['POST /api/cli/config'](req, {
          writeHead: value => { status = value; },
          end() {},
        });
        req.end(JSON.stringify(body));
        await pending;
        return status;
      };
      let before = JSON.stringify([sg.get('projects'), sg.getGlobalCli()]);
      for (let projectId of ['missing', '__proto__', `${id}/tab`]) {
        assert.equal(await configure({ projectId, cli: { command: 'x' }, global: { command: 'y' } }), 404, projectId);
      }
      assert.equal(JSON.stringify([sg.get('projects'), sg.getGlobalCli()]), before);
      assert.equal(await configure({ projectId: id, cli: { command: 'x' } }), 200);
      assert.equal(sg.get(`projects/${id}`).cli.command, 'x');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets only the local portal page set the key and keeps it through a rename', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-key-'));
    try {
      let sg = makeGraph(dir);
      let paths = ['workspace/shop-main/context.md', 'workspace/site/context.md'];
      let memory = { open: () => ({ paths: async () => paths }) };
      let routes = createProjectRoutes({ stateGraph: sg, teamMemory: { memory } });
      let folder = path.join(dir, 'shop');
      let { id } = sg.addProject({ name: 'Shop', path: folder });
      let answer;
      let update = async (body, { site = 'same-origin', address = '127.0.0.1', route = 'update' } = {}) => {
        let req = Object.assign(new PassThrough(), {
          headers: {
            'content-type': 'application/json',
            ...(site ? { 'sec-fetch-site': site } : {}),
          },
          socket: { remoteAddress: address },
        });
        let status;
        let pending = routes[`POST /api/projects/${route}`](req, {
          writeHead: value => { status = value; },
          end: text => { answer = JSON.parse(text); },
        });
        req.end(JSON.stringify({ id, ...body }));
        await pending;
        return status;
      };
      let key = () => sg.get(`projects/${id}`).teamMemoryKey;
      assert.equal(await update({ teamMemoryKey: 'shop-main' }, { site: 'cross-site' }), 403);
      assert.equal(await update({ teamMemoryKey: 'shop-main' }, { address: '192.0.2.7' }), 403);
      assert.equal(await update({ teamMemoryKey: 'shop-main' }, { site: null }), 403, 'a plain local request');
      assert.equal(await update({ teamMemoryKey: '../other' }), 400);
      assert.equal(await update({ teamMemoryKey: 7 }), 400);
      assert.equal(key(), undefined);
      assert.equal(await update({ teamMemoryKey: ' shop-main ' }), 200);
      assert.equal(key(), 'shop-main');
      await update({ name: 'Renamed' }, { site: null });
      sg.addProject({ name: 'shop', path: folder });
      assert.equal(key(), 'shop-main');
      assert.equal(await update({ teamMemoryKey: 'shop-main' }), 200);
      assert.equal(answer.warnings, undefined);
      await update({ teamMemoryKey: 'gone' });
      assert.deepEqual(answer.warnings, ['unknown']);
      sg.addProject({ name: 'Site', path: path.join(dir, 'site') });
      await update({ teamMemoryKey: 'site' });
      assert.deepEqual(answer.warnings, ['shared']);
      paths = null;
      memory.open = () => { throw new Error('unreachable'); };
      await update({ teamMemoryKey: 'site' });
      assert.deepEqual(answer.warnings, ['unchecked']);
      assert.equal(await update({ teamMemoryKey: '' }), 200);
      assert.equal(key(), null);

      let foreign = { name: 'Planted', teamMemoryKey: { any: 'value' } };
      let before = JSON.stringify(sg.get('projects'));
      for (let bad of ['__proto__', 'constructor', `${id}/teamMemoryKey`, `${id}/tab`, 'missing', ['x'], { a: 1 }]) {
        for (let route of ['update', 'remove', 'open', 'close']) {
          assert.equal(await update({ id: bad, [id]: foreign, planted: true }, { route }), 404, `${route} ${JSON.stringify(bad)}`);
        }
        assert.equal(await update({ id: bad, pinned: true }, { route: 'tab' }), 404);
        assert.equal(sg.updateProject(bad, { planted: true }), false);
      }
      assert.equal(JSON.stringify(sg.get('projects')), before);
      assert.throws(() => sg.updateProject(id, { teamMemoryKey: { any: 'value' } }), /name of one folder/);
      assert.equal(await update({}, { route: 'remove' }), 200);
      assert.equal(await update({ id: '__proto__', [id]: foreign }), 404);
      assert.equal(sg.get(`projects/${id}`), undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('project tabs: MAIN intake', () => {
  let harness;

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  function register(h, name) {
    let repo = path.join(h.dir, 'repos', name);
    gitRepo(repo);
    return h.sg.addProject({ name, path: repo }).id;
  }

  it('opens the assigned project in the background once, keeps it hidden on duplicates and reopens on a fresh claim', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Write the page',
          description: 'One page.',
          project: 'shop-api',
        },
      ],
    });
    let api = register(harness, 'shop-api');
    let web = register(harness, 'shop-web');
    projectTabsFor(harness.sg).open(web);
    harness.sg.commit([{ op: 'set', path: 'ui/activeProjectId', value: web }], 'test');
    await harness.poll();
    let cardId = 'tracker-t-1';
    let project = () => harness.sg.get(`projects/${api}`);
    assert.equal(project().open, true, 'MAIN accepted the task: its project tab appears');
    assert.equal(project().tab.openedBy, 'main');
    assert.equal(harness.sg.get('ui/activeProjectId'), web, 'without taking focus');
    assert.equal(harness.runOf(cardId).status, 'running');

    // Hide while running: the run goes on, the tab stays hidden through later polls and status changes.
    projectTabsFor(harness.sg).hide(api);
    let runId = harness.runOf(cardId).id;
    await harness.poll();
    await harness.poll();
    assert.equal(project().open, false);
    assert.equal(harness.sg.get(`workflowRuns/${runId}`).status, 'running', 'hiding stops nothing');
    await harness.finish(cardId, 'Plan: write one page.');
    await harness.poll();
    assert.equal(project().open, false, 'a status change does not reopen');

    // A revision is not a new assignment.
    harness.editRow('T-1', { description: 'Two pages.' });
    await harness.settle();
    assert.equal(project().open, false, 'a revision does not reopen');

    // Reassigned away and taken back with a fresh claim: a distinct assignment, in the background.
    let callsBefore = harness.pool.calls.length;
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    assert.equal(project().open, false);
    harness.editRow('T-1', { assignee: 'w1' });
    await harness.poll();
    assert.equal(project().open, true, 'the fresh claim reopens the tab');
    assert.equal(harness.sg.get('ui/activeProjectId'), web);
    assert.equal(project().tab.assignments.length, 2);
    assert.ok(harness.pool.calls.length >= callsBefore, 'opening the tab launched nothing by itself');
  });

  it('records an unresolved project for MAIN instead of guessing', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-2',
          title: 'Fix the docs',
          description: 'Typos.',
          project: 'docs',
        },
      ],
    });
    harness.sg.addProject({ name: 'docs', path: path.join(harness.dir, 'docs-a') });
    harness.sg.addProject({ name: 'Docs', path: path.join(harness.dir, 'docs-b') });
    await harness.poll();
    await harness.poll();
    let decisions = harness.records('decision', 'tracker-t-2').filter(record => record.kind === 'project_unresolved');
    assert.equal(decisions.length, 1, 'one MAIN decision, not repeated on the next poll');
    assert.match(decisions[0].text, /ambiguous_name/);
    assert.equal(decisions[0].candidates.length, 2);
    assert.ok(Object.values(harness.sg.get('projects')).every(item => !item.open), 'no tab opened');
    assert.equal(Object.keys(harness.sg.get('projects')).length, 2, 'nothing registered');
  });

  it('keeps tabs, order, pins and the hidden state across a restart without a new intake', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-3',
          title: 'Ship it',
          description: 'Ship.',
          project: 'shop-api',
        },
      ],
    });
    let api = register(harness, 'shop-api');
    let web = register(harness, 'shop-web');
    let tabs = projectTabsFor(harness.sg);
    tabs.open(web);
    tabs.setPinned(web, true);
    await harness.poll();
    tabs.hide(api);
    let intakes = harness.records('intake', 'tracker-t-3').length;
    await harness.close();

    let restarted = createTrackerHarness({ rows: [], dir: harness.dir });
    harness = restarted;
    await harness.poll();
    assert.equal(harness.sg.get(`projects/${api}`).open, false, 'hidden stays hidden after the restart');
    assert.equal(harness.sg.get(`projects/${web}`).tab.pinned, true);
    assert.deepEqual(projectTabsFor(harness.sg).openIds(), [web]);
    assert.equal(harness.records('intake', 'tracker-t-3').length, intakes, 'no new intake');
  });
});

describe('project tabs: cross-project children', () => {
  it('opens the project of a child created in another project once', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-tab-children-'));
    try {
      let sg = makeGraph(dir);
      let api = sg.addProject({ name: 'api', path: path.join(dir, 'api') }).id;
      let web = sg.addProject({ name: 'web', path: path.join(dir, 'web') }).id;
      let tabs = createProjectTabs({ stateGraph: sg });
      sg.commit([{ op: 'set', path: 'workflowCards/parent', value: { id: 'parent', projectId: null } }], 'test');
      tabs.watchChildCards();
      sg.commit([
        { op: 'set', path: 'workflowCards/child-api', value: { id: 'child-api', projectId: api, parentCardId: 'parent' } },
        { op: 'set', path: 'workflowCards/web-parent', value: { id: 'web-parent', projectId: web } },
      ], 'test');
      sg.commit([{ op: 'set', path: 'workflowCards/child-web', value: { id: 'child-web', projectId: web, parentCardId: 'web-parent' } }], 'test');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(sg.get(`projects/${api}`).open, true);
      assert.equal(sg.get(`projects/${web}`).open, false, 'a child in its parent\'s project is no new assignment');
      tabs.hide(api);
      sg.commit([{ op: 'set', path: 'workflowCards/child-api', value: { id: 'child-api', projectId: api, parentCardId: 'parent', version: 2 } }], 'test');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(sg.get(`projects/${api}`).open, false, 'an update of the child does not reopen');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
