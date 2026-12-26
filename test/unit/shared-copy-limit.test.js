import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { readWorktreeOwner } from '../../src/node/card-worktree-record.js';
import { copiesReport } from '../../src/node/shared-copy/copies-report.js';
import { createProjectRoutes } from '../../src/node/server/api-routes-projects.js';
import { inPublicationTurn, setCopyLimit } from '../../src/node/shared-copy/copy-limit.js';
import { copySettingWarnings, endUnusedLimit, provisionSharedCopy } from '../../src/node/shared-copy/provision-copy.js';
import { sharedCopyHint } from '../../src/node/shared-copy/shared-prompt.js';
import { createManagedWorktree } from '../../src/node/workspace-lifecycle/worktree.js';
import { provisionWorktree, reapOrphanWorktrees, removeWorktree } from '../../src/node/workflow-worktree.js';
import { git, read, sharedFixture, temporaryRepo, userGitConfig, writeFiles } from '../setup/shared-copy-repo.js';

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

  it('tells a lock it cannot write from a publication that runs', async () => {
    await setCopyLimit(place.repo, true);
    let common = path.join(place.repo, '.git');
    let refusal = problem => new Error(problem ? `lock: ${problem.message}` : 'another publication');
    fs.chmodSync(common, 0o555);
    try {
      await assert.rejects(inPublicationTurn(place.repo, async () => {}, refusal), /lock: EACCES/);
    } finally {
      fs.chmodSync(common, 0o755);
    }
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

  it('stays off when an earlier shared card goes on after the switch back, unless another project shares the repository', async () => {
    let card = await fixture.card('a');
    fixture.stateGraph.updateProject('demo', { workingCopy: 'own' }, 'test');
    await endUnusedLimit(fixture.stateGraph.get('projects'), place.repo);
    assert.equal((await own('first')).ok, true, 'the switch ends the limit');
    await fixture.copies.ensure(card, place.repo);
    assert.equal((await own('second')).ok, true, 'the next stage of the earlier card does not bring it back');

    fixture.stateGraph.commit([{ op: 'set', path: 'projects/docs', value: { id: 'docs', path: place.repo, workingCopy: 'shared' } }], 'test');
    await fixture.copies.ensure(card, place.repo);
    await endUnusedLimit(fixture.stateGraph.get('projects'), place.repo);
    assert.match((await own('third')).error, /one shared copy/);
  });

  it('ends at once when the project setting changes', async () => {
    await fixture.card('a');
    let update = async workingCopy => {
      let req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/api/projects/update',
        headers: { 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
      });
      let status;
      let res = { writeHead: code => { status = code; }, setHeader: () => {}, end: () => {} };
      let done = createProjectRoutes({ stateGraph: fixture.stateGraph })['POST /api/projects/update'](req, res);
      req.emit('data', Buffer.from(JSON.stringify({ id: 'demo', workingCopy })));
      req.emit('end');
      await done;
      assert.equal(status ?? res.statusCode, 200);
    };
    await update('shared');
    assert.equal((await own('first')).ok, false);
    await update('own');
    assert.equal((await own('first')).ok, true);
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

  // The commit of a card stays in the shared branch while the base moves.
  async function ownCommitBesideBase(base) {
    let dir = (await fixture.card('a')).metadata.worktree.path;
    writeFiles(dir, { 'src/a.js': 'of the card\n' });
    git(['commit', '-qam', 'fix: change a'], dir);
    writeFiles(place.repo, base);
    git(['add', '--', ...Object.keys(base)], place.repo);
    git(['commit', '-qm', 'newer'], place.repo);
    return { dir, own: git(['rev-parse', 'HEAD'], dir) };
  }

  async function report() {
    let [record] = fixture.copies.records();
    return copiesReport(record, { runsIn: () => [], now: Date.now() });
  }

  it('brings the newer base in beside own commits, and keeps them', async () => {
    let { dir, own } = await ownCommitBesideBase({ 'src/b.js': 'newer\n' });
    let [b] = await Promise.all([fixture.card('b'), fixture.card('c')]);
    assert.deepEqual([read(dir, 'src/a.js'), read(dir, 'src/b.js')], ['of the card\n', 'newer\n']);
    assert.deepEqual(git(['show', '-s', '--format=%P', 'HEAD'], dir).split(' '), [own, git(['rev-parse', 'main'], place.repo)]);
    assert.equal(git(['status', '--porcelain'], dir), '');
    assert.doesNotMatch(git(['show', '-s', '--format=%B', 'HEAD'], dir), /Card:/);
    let head = git(['rev-parse', 'HEAD'], dir);
    await fixture.card('d');
    assert.equal(git(['rev-parse', 'HEAD'], dir), head, 'no second merge without a newer base');
    assert.equal((await fixture.copies.brief(b)).baseGap, null);
    let { shared, integration, warnings } = await report();
    assert.deepEqual([shared.behind, shared.ahead, shared.waiting, integration.fastForward, warnings], [0, 2, 1, true, []]);
  });

  it('changes nothing on a conflict, and says so to the card and in the report', async () => {
    let { dir, own } = await ownCommitBesideBase({ 'src/a.js': 'of the base\n', 'src/b.js': 'newer\n' });
    let made = await fixture.copies.ensure({ id: 'b', projectId: 'demo', metadata: {} }, place.repo);
    assert.match(made.notice.text, /1 commits behind main, because its own commits conflict in src\/a\.js\./);
    assert.deepEqual([git(['rev-parse', 'HEAD'], dir), git(['status', '--porcelain'], dir), read(dir, 'src/b.js')], [own, '', 'b1\n']);
    let b = await fixture.card('b');
    assert.match(sharedCopyHint(await fixture.copies.brief(b)), /conflict in src\/a\.js.*git show main:<file>/s);
    assert.match((await report()).warnings.join('\n'), /conflict in src\/a\.js/);

    writeFiles(dir, { 'src/a.js': 'of the base\n' });
    git(['commit', '-qam', 'fix: take the change of the base'], dir);
    assert.equal((await fixture.copies.ensure(b, place.repo)).notice, null);
    assert.equal(read(dir, 'src/b.js'), 'newer\n');
    assert.deepEqual((await report()).warnings, []);
  });

  it('stays behind and loses nothing while a card holds a file, or a changed or ignored file is in the way', async () => {
    let { dir, own } = await ownCommitBesideBase({ 'src/b.js': 'newer\n', 'notes.txt': 'of the base\n' });
    let stays = async reason => {
      let made = await fixture.copies.ensure({ id: 'b', projectId: 'demo', metadata: {} }, place.repo);
      assert.equal(fixture.copies.records()[0].baseGap.reason, reason);
      assert.deepEqual([git(['rev-parse', 'HEAD'], dir), read(dir, 'src/b.js')], [own, 'b1\n']);
      return made.notice?.text ?? null;
    };
    let a = fixture.cards.get('a');
    assert.equal((await fixture.copies.hold(a, ['src/c.js'])).granted, true);
    assert.equal(await stays('busy'), null);
    assert.deepEqual(fixture.copies.heldFiles(a), ['src/c.js']);
    fixture.copies.release(a);

    writeFiles(dir, { 'src/c.js': 'nobody\n' });
    assert.match(await stays('changed'), /src\/c\.js/);
    assert.equal(read(dir, 'src/c.js'), 'nobody\n');
    writeFiles(dir, { 'src/c.js': 'c1\n' });

    fs.appendFileSync(path.join(place.repo, '.git/info/exclude'), 'notes.txt\n');
    writeFiles(dir, { 'notes.txt': 'only here\n' });
    assert.match(await stays('failed'), /notes\.txt/);
    assert.equal(read(dir, 'notes.txt'), 'only here\n');
  });

  it('names the files Git refuses to overwrite, without advice before them', async () => {
    let names = [1, 2, 3, 4, 5].map(number => `notes-of-the-team-${number}.txt`);
    let { dir } = await ownCommitBesideBase(Object.fromEntries(names.map(name => [name, 'of the base\n'])));
    fs.appendFileSync(path.join(place.repo, '.git/info/exclude'), 'notes-of-the-team-*\n');
    writeFiles(dir, Object.fromEntries(names.map(name => [name, name.includes('1') ? 'of the base\n' : 'only here\n'])));
    await fixture.card('b');
    let { reason, detail } = fixture.copies.records()[0].baseGap;
    assert.equal(reason, 'failed');
    assert.match(detail, /^error: /);
    assert.doesNotMatch(detail, /hint:/);
    for (let name of names) assert.ok(detail.includes(name), name);
    assert.equal(read(dir, names[0]), 'of the base\n', 'an ignored file with the content of the base stays too');
  });

  it('stays on the old state when the base brings submodules, and cards go on', async () => {
    let { dir, own } = await ownCommitBesideBase({ 'src/b.js': 'newer\n' });
    git(['update-index', '--add', '--cacheinfo', `160000,${git(['rev-parse', 'HEAD'], place.repo)},module`], place.repo);
    git(['commit', '-qm', 'feat: add a module'], place.repo);
    let b = await fixture.card('b');
    assert.deepEqual([git(['rev-parse', 'HEAD'], dir), git(['status', '--porcelain'], dir)], [own, '']);
    assert.match(sharedCopyHint(await fixture.copies.brief(b)), /2 commits behind main, because main cannot be shared: it has submodules/);
    assert.match((await report()).warnings.join('\n'), /it has submodules/);
    assert.equal((await fixture.copies.hold(b, ['src/a.js'])).granted, true);
    fixture.copies.release(b);

    git(['rm', '-q', '--cached', 'module'], place.repo);
    git(['commit', '-qm', 'fix: remove the module'], place.repo);
    await fixture.card('c');
    assert.equal(read(dir, 'src/b.js'), 'newer\n');
    assert.deepEqual((await report()).warnings, []);
  });

  it('stays on the old state when the base brings a commit hook, and cards go on', async () => {
    let dir = (await fixture.card('a')).metadata.worktree.path;
    let old = git(['rev-parse', 'HEAD'], dir);
    git(['config', 'core.hooksPath', '.husky'], place.repo);
    writeFiles(place.repo, { '.husky/pre-commit': '#!/bin/sh\n', '.husky/pre-push': '#!/bin/sh\n' });
    fs.chmodSync(path.join(place.repo, '.husky/pre-push'), 0o755);
    git(['add', '.husky'], place.repo);
    git(['commit', '-qm', 'chore: add files that are no commit hook'], place.repo);
    let harmless = git(['rev-parse', 'HEAD'], place.repo);
    await fixture.card('b');
    assert.equal(git(['rev-parse', 'HEAD'], dir), harmless);
    assert.notEqual(harmless, old);

    git(['update-index', '--chmod=+x', '.husky/pre-commit'], place.repo);
    git(['commit', '-qm', 'chore: add a commit hook'], place.repo);
    let made = await fixture.copies.ensure({ id: 'c', projectId: 'demo', metadata: {} }, place.repo);
    assert.match(made.notice.text, /main cannot be shared: it has a commit hook of its own \(pre-commit\)/);
    assert.equal(git(['rev-parse', 'HEAD'], dir), harmless);
  });

  it('refuses submodules', async () => {
    git(['update-index', '--add', '--cacheinfo', `160000,${git(['rev-parse', 'HEAD'], place.repo)},module`], place.repo);
    await assert.rejects(fixture.card('b'), /submodules/);
    assert.equal(copyCount(), 1);
  });

  function hookFile(folder, name = 'pre-commit') {
    writeFiles(place.repo, { [`${folder}/${name}`]: '#!/bin/sh\n' });
    fs.chmodSync(path.join(place.repo, folder, name), 0o755);
    return path.join(place.repo, folder, name);
  }

  it('refuses commit hooks in the hook folder of the repository, whatever they do', async () => {
    for (let name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-merge-commit']) {
      let file = hookFile('.git/hooks', name);
      await assert.rejects(fixture.card('a'), new RegExp(`commit hook of its own \\(${name}\\)`));
      fs.rmSync(file);
    }
    git(['config', 'core.hooksPath', '.husky'], place.repo);
    hookFile('.husky');
    await assert.rejects(fixture.card('a'), /commit hook of its own/);
    fs.chmodSync(path.join(place.repo, '.husky/pre-commit'), 0o644);
    hookFile('.husky', 'pre-push');
    hookFile('.husky', 'pre-commit.sample');
    writeFiles(place.repo, { 'package.json': JSON.stringify({ devDependencies: { 'lint-staged': '1' } }) });
    await fixture.card('a');
  });

  it('refuses a commit hook that only the branch of the copy brings', async () => {
    let dir = (await fixture.card('a')).metadata.worktree.path;
    git(['config', 'core.hooksPath', '.husky'], place.repo);
    await fixture.card('b');
    writeFiles(dir, { '.husky/pre-commit': '#!/bin/sh\n' });
    fs.chmodSync(path.join(dir, '.husky/pre-commit'), 0o755);
    await assert.rejects(fixture.card('c'), /commit hook of its own \(pre-commit\)/);
  });

  it('refuses a commit hook in the configuration of the repository, also in an included file', async () => {
    let included = path.join(place.root, 'team.gitconfig');
    git(['config', '--file', included, 'hook.team.command', 'true'], place.repo);
    git(['config', '--file', included, 'hook.team.event', 'post-commit'], place.repo);
    git(['config', 'include.path', included], place.repo);
    await assert.rejects(fixture.card('a'), /hook\.team\.event=post-commit/);
    git(['config', '--file', included, 'hook.team.event', 'pre-push'], place.repo);
    await fixture.card('a');
  });

  it('allows the hooks of the user', async () => {
    let end = userGitConfig(place.root, [['core.hooksPath', path.dirname(hookFile('../user-hooks'))], ['hook.check.command', 'true'], ['hook.check.event', 'pre-commit']]);
    try {
      await fixture.card('a');
    } finally {
      end();
    }
  });

  function provision(owner) {
    return provisionSharedCopy({
      repoRoot: place.repo, worktreeRoot: path.join(place.root, 'copies'), projectsRoot: null, owner, mayFollow: () => false, knownBase: () => null,
    });
  }

  it('finishes a copy whose making was interrupted, but never one of another installation', async () => {
    let target = path.join(place.root, 'copies/shared');
    let mark = path.join(place.repo, '.git/agent-portal-shared-copy-start.json');
    git(['worktree', 'add', '-q', '-b', 'agent-portal-shared', target, 'main'], place.repo);
    assert.match((await provision('owner-1')).reason, /another installation/, 'a copy without a mark is nobody\'s to take');
    fs.writeFileSync(mark, JSON.stringify({ owner: 'owner-1', path: target }));
    assert.match((await provision('owner-2')).reason, /another installation/);
    fs.writeFileSync(mark, JSON.stringify({ owner: 'owner-1', path: place.repo }));
    assert.match((await provision('owner-1')).reason, /another installation/, 'the mark is for another folder');
    fs.writeFileSync(mark, JSON.stringify({ owner: 'owner-1', path: target }));
    // Git was stopped before it had written every file.
    fs.rmSync(path.join(target, 'src/b.js'));
    writeFiles(target, { 'src/c.js': 'edited\n' });
    let made = await provision('owner-1');
    assert.equal(made.ok, true, made.reason);
    assert.deepEqual([read(target, 'src/b.js'), read(target, 'src/c.js')], ['b1\n', 'c1\n']);
    let saved = git(['for-each-ref', '--format=%(refname)', 'refs/agent-portal/shared-copy/'], place.repo);
    assert.equal(git(['show', `${saved}:src/c.js`], place.repo), 'edited', 'what was there is saved first');
    assert.equal(await readWorktreeOwner(target), 'owner-1');
    assert.equal(fs.existsSync(mark), false);
    assert.equal(copyCount(), 2);
    assert.match((await provision('owner-2')).reason, /another installation/);
  });

  it('names projects of one repository that are set differently', async () => {
    let projects = {
      demo: { id: 'demo', path: place.repo, workingCopy: 'shared' },
      docs: { id: 'docs', name: 'Docs', path: place.repo },
      other: { id: 'other', path: place.root },
    };
    let warnings = await copySettingWarnings(projects, 'demo');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Docs has the same repository/);
    assert.deepEqual(await copySettingWarnings({ ...projects, docs: { ...projects.docs, workingCopy: 'shared' } }, 'demo'), []);
  });

  it('leaves a checkout made by hand alone after its own creation failed', async () => {
    let target = path.join(place.root, 'copies/shared');
    writeFiles(target, { 'in-the-way.txt': 'x\n' });
    await assert.rejects(provision('owner-1'), /git worktree add failed/);
    fs.rmSync(target, { recursive: true });
    git(['worktree', 'prune'], place.repo);
    git(['worktree', 'add', '-q', '-B', 'agent-portal-shared', target, 'main'], place.repo);
    assert.match((await provision('owner-1')).reason, /another installation/);
  });
});
