import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

function gitRepo(dir) {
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
  return git;
}

// A new card belongs to a registry project: a card created with a repository only, or with a project name,
// gets the registry id; a cross-project parent created with `projectId: null` stays global.
describe('workflow card project identity', () => {
  let dir;
  let sg;
  let service;
  let ids;
  let repos;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-card-project-'));
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
    });
    let clock = 1_000;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${clock++}`,
      projectRoot: path.join(dir, 'portal'),
    });
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    repos = {
      web: path.join(dir, 'repos', 'shop-web'),
      api: path.join(dir, 'repos', 'shop-api'),
      portal: path.join(dir, 'portal'),
    };
    gitRepo(repos.web);
    gitRepo(repos.api)('worktree', 'add', '-q', path.join(dir, 'worktrees', 'api-card'), '-b', 'card');
    gitRepo(repos.portal);
    ids = {
      web: sg.addProject({ name: 'shop-web', path: repos.web }).id,
      api: sg.addProject({ name: 'Shop-API', path: repos.api }).id,
      portal: sg.addProject({ name: 'portal', path: repos.portal }).id,
      docsA: sg.addProject({ name: 'docs', path: path.join(dir, 'docs-a') }).id,
      docsB: sg.addProject({ name: 'Docs', path: path.join(dir, 'docs-b') }).id,
    };
  });

  after(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let principal = humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' });
  let create = fields => service.createOrUpdateCard({
    title: fields.id,
    columnId: 'ready',
    ...fields,
  }, principal).card;

  it('gives a card created with only a repository that repository\'s registry project', () => {
    assert.equal(create({ id: 'cwd-only', cwd: repos.web }).projectId, ids.web);
    assert.equal(create({ id: 'worktree-only', cwd: path.join(dir, 'worktrees', 'api-card') }).projectId, ids.api, 'a worktree counts as its main checkout');
    assert.equal(create({ id: 'unregistered', cwd: path.join(dir, 'elsewhere') }).projectId, null, 'nothing is guessed');
  });

  it('resolves a project name to its registry id and leaves an ambiguous one as given', () => {
    assert.equal(create({ id: 'named', projectId: 'shop-api' }).projectId, ids.api);
    assert.equal(create({ id: 'by-id', projectId: ids.web, cwd: repos.web }).projectId, ids.web);
    assert.equal(create({ id: 'ambiguous', projectId: 'docs' }).projectId, 'docs');
    assert.equal(create({ id: 'conflict', projectId: 'shop-web', cwd: repos.api }).projectId, 'shop-web', 'a name that its repository contradicts stays unresolved');
  });

  it('keeps a cross-project parent global and never moves an existing card', () => {
    let parent = create({ id: 'global-parent', projectId: null, cwd: repos.web });
    assert.equal(parent.projectId, null);
    service.updateWorkItem({ cardId: 'global-parent', patch: { title: 'Checkout across web and API' } }, { principal });
    assert.equal(service.getCard('global-parent').projectId, null);
  });

  it('puts a new work item without a repository in the project of the board root', async () => {
    let result = await service.createWorkItem({ id: 'root-item', title: 'Board root work', columnId: 'backlog' }, { principal });
    assert.equal(result.card.projectId, ids.portal);
  });

  it('names a parent of another project in the card detail of a project board', () => {
    create({ id: 'checkout', title: 'Checkout across web and API', projectId: null, cwd: repos.web });
    create({ id: 'payment-form', projectId: ids.web, cwd: repos.web, parentCardId: 'checkout' });
    let parent = {
      id: 'checkout',
      title: 'Checkout across web and API',
      projectId: null,
      columnId: 'ready',
    };
    let detail = service.getWorkflowCardDetail({ cardId: 'payment-form', projectId: ids.web });
    assert.equal(detail.card.projectId, ids.web);
    assert.deepEqual(detail.card.relatedCards, [parent]);
    assert.deepEqual(service.getWorkflowCardDetail({ cardId: 'payment-form' }).card.relatedCards, [parent], 'the same names on the Global board');
    assert.equal(service.getWorkflowCardDetail({ cardId: 'cwd-only' }).card.relatedCards, undefined, 'a card without relations has none');
  });
});
