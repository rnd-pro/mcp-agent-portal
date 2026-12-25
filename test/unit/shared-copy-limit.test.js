import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { setCopyLimit } from '../../src/node/shared-copy/copy-limit.js';
import { createManagedWorktree } from '../../src/node/workspace-lifecycle/worktree.js';
import { provisionWorktree, reapOrphanWorktrees, removeWorktree } from '../../src/node/workflow-worktree.js';
import { git, read, sharedFixture, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';

const run = promisify(execFile);

let place;
let fixture;

function copyCount() {
  return git(['worktree', 'list'], place.repo).split('\n').length;
}

function own(cardId) {
  return provisionWorktree({ repoRoot: place.repo, worktreeRoot: path.join(place.root, 'copies'), cardId, owner: 'owner-1' });
}

beforeEach(() => {
  place = temporaryRepo();
  fixture = sharedFixture(place);
});

afterEach(() => fixture.close());

describe('limit on the copies of a repository', () => {
  it('keeps two checkouts when processes start eight copies at once', async () => {
    await setCopyLimit(place.repo, true);
    let shared = `
      import { provisionSharedCopy } from ${JSON.stringify(path.resolve('src/node/shared-copy/provision-copy.js'))};
      let made = await provisionSharedCopy({ repoRoot: process.argv[1], worktreeRoot: process.argv[2], projectsRoot: null, owner: 'owner-1',
        mayFollow: () => false, knownBase: () => null });
      console.log(JSON.stringify(made));`;
    let ownCopy = `
      import { provisionWorktree } from ${JSON.stringify(path.resolve('src/node/workflow-worktree.js'))};
      let made = await provisionWorktree({ repoRoot: process.argv[1], worktreeRoot: process.argv[2], cardId: process.argv[3], owner: 'owner-1' });
      console.log(JSON.stringify(made));`;
    let start = (script, id) => run(process.execPath, ['--input-type=module', '-e', script, place.repo, path.join(place.root, 'copies'), id])
      .then(({ stdout }) => JSON.parse(stdout.trim().split('\n').at(-1)));
    let results = await Promise.all([1, 2, 3, 4].flatMap(id => [start(shared, `s${id}`), start(ownCopy, `o${id}`)]));
    assert.equal(copyCount(), 2);
    assert.deepEqual(results.map(result => result.ok), [true, false, true, false, true, false, true, false], JSON.stringify(results));
    assert.equal(new Set(results.filter(result => result.ok).map(result => result.copy.path)).size, 1);
    assert.match(results[1].error, /one shared copy/);
  });

  it('is off for a project with own copies, and ends when the last project is set back', async () => {
    assert.equal((await own('first')).ok, true);
    await fixture.card('a');
    assert.equal(copyCount(), 3, 'an old project above the limit still gets its shared copy');
    assert.equal((await own('second')).ok, false);

    fixture.stateGraph.updateProject('demo', { workingCopy: 'own' }, 'test');
    assert.equal(await fixture.copies.ensure({ id: 'new', projectId: 'demo', metadata: {} }, place.repo), null);
    assert.equal((await own('second')).ok, true);
  });

  it('holds for a copy that a person asks for in the workspace settings', async () => {
    let request = taskId => ({ repoRoot: place.repo, projectsRoot: place.root, projectId: 'demo', taskId, baseRef: 'main', branch: `task/${taskId}` });
    await createManagedWorktree(request('before'));
    git(['worktree', 'remove', git(['worktree', 'list', '--porcelain'], place.repo).split('worktree ').at(-1).split('\n')[0]], place.repo);
    await fixture.card('a');
    await assert.rejects(createManagedWorktree(request('after')), /one shared copy/);
    assert.equal(copyCount(), 2);
  });

  it('leaves a card with its own copy there, and a shared card in the shared copy', async () => {
    let card = { id: 'old', projectId: 'demo', metadata: { worktree: { path: '/kept', branch: 'agent-portal/old' } } };
    assert.equal(await fixture.copies.ensure(card, place.repo), null);
    let shared = await fixture.card('a');
    fixture.stateGraph.updateProject('demo', { workingCopy: 'own' }, 'test');
    let again = await fixture.copies.ensure(shared, place.repo);
    assert.equal(again.record.path, shared.metadata.worktree.path);
  });

  it('never removes the shared copy as a card copy or an orphan', async () => {
    let { metadata: { worktree } } = await fixture.card('a');
    let removed = await removeWorktree({
      repoRoot: place.repo, worktreePath: worktree.path, branch: worktree.branch, baseRef: 'main', owner: 'owner-1',
    });
    assert.equal(removed.code, 'shared');
    await reapOrphanWorktrees({
      repoRoot: place.repo, worktreeRoot: path.join(place.root, 'copies'), projectsRoots: [], isLive: () => false, owner: 'owner-1',
      reapUnmarked: true, onRetained: () => {}, skip: () => false,
    });
    assert.equal(fs.existsSync(worktree.path), true);
  });

  it('refuses repositories whose files or hooks it cannot keep apart', async () => {
    writeFiles(place.repo, { 'package.json': JSON.stringify({ devDependencies: { 'lint-staged': '1' } }) });
    await assert.rejects(fixture.card('a'), /lint-staged/);
    assert.equal(copyCount(), 1);
  });

  it('follows the base while no card holds a file, and stays on it when the main checkout moves to another branch', async () => {
    let a = await fixture.card('a');
    let dir = a.metadata.worktree.path;
    writeFiles(place.repo, { 'src/a.js': 'newer\n' });
    git(['commit', '-qam', 'newer'], place.repo);
    await fixture.card('b');
    assert.equal(read(dir, 'src/a.js'), 'newer\n');

    git(['switch', '-qc', 'experiment'], place.repo);
    writeFiles(place.repo, { 'src/a.js': 'experiment\n' });
    git(['commit', '-qam', 'experiment'], place.repo);
    assert.equal((await fixture.card('c')).metadata.worktree.baseRef, 'main');
    assert.equal(read(dir, 'src/a.js'), 'newer\n');
  });
});
