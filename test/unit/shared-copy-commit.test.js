import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { stageOnly } from '../../src/node/shared-copy/copy-files.js';
import { withScratchIndex } from '../../src/node/workflow-commit-changes.js';
import { cardAlias } from '../../src/node/workflow-commit-gate.js';
import { git, read, sharedFixture, temporaryRepo, userGitConfig, writeFiles } from '../setup/shared-copy-repo.js';

const CHECKS = { artifacts: { ok: true, detail: 'fixture' } };

let place;
let endUserConfig;
let fixture;
let copies;
let dir;
let a;
let b;

async function revision(card) {
  return (await copies.revisionOf(card)).key;
}

async function review(card, manifest, subject = `fix: change ${card.id}`) {
  let key = await revision(card);
  let result = await copies.review(card, {
    worktreePath: dir, repoRoot: place.repo, targetBranch: 'main', manifest, message: { subject, body: '' }, title: card.title,
    audit: { status: 'approved', artifactRevision: key }, revision: key, reviewChecks: CHECKS,
  });
  if (result.approval) card.metadata.commitApproval = result.approval;
  return result;
}

function record(card, commit) {
  card.metadata.commitApproval = { ...card.metadata.commitApproval, committedSha: commit.sha };
  card.metadata.publication = { commits: [{ sha: commit.sha, paths: commit.paths }] };
  copies.release(card);
}

function filesOf(sha) {
  return git(['show', '--name-only', '--format=', sha], dir).split('\n').sort();
}

beforeEach(async () => {
  place = temporaryRepo();
  fixture = sharedFixture(place);
  copies = fixture.copies;
  [a, b] = [await fixture.card('a'), await fixture.card('b')];
  dir = a.metadata.worktree.path;
  await copies.hold(a, ['src/a.js', 'src/new.js']);
  await copies.hold(b, ['src/b.js']);
  writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new.js': 'new\n', 'src/b.js': 'b2\n' });
});

afterEach(() => {
  endUserConfig?.();
  endUserConfig = null;
  return fixture.close();
});

// A hook for all repositories of the user: one of the repository itself is refused.
function installHook(name, body) {
  let hooks = path.join(place.root, 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  endUserConfig ??= userGitConfig(place.root, [['core.hooksPath', hooks]]);
}

describe('commit of one card in a shared copy', () => {
  it('holds the reviewed files only, and leaves the edits of the other card as they are', async () => {
    assert.equal((await review(a, ['src/a.js', 'src/new.js'])).committable, true);
    let before = await revision(a);
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(commit.ok, true, commit.reason);
    assert.deepEqual(filesOf(commit.sha), ['src/a.js', 'src/new.js']);
    assert.equal(read(dir, 'src/b.js'), 'b2\n');
    assert.equal(git(['status', '--porcelain'], dir), 'M src/b.js', 'the index was refreshed for the landed files');
    assert.equal(await revision(a), before, 'a landed commit does not move the revision');
    record(a, commit);
    assert.equal(await revision(a), before, 'nor does its record');
  });

  it('refuses a list with a file of another card, and one that leaves out an own change', async () => {
    assert.match((await review(a, ['src/a.js', 'src/new.js', 'src/b.js'])).reason, /does not hold src\/b\.js/);
    assert.match((await review(a, ['src/a.js'])).reason, /src\/new\.js/);
  });

  it('ignores what a person staged', async () => {
    git(['add', 'src/b.js'], dir);
    await review(a, ['src/a.js', 'src/new.js']);
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.deepEqual(filesOf(commit.sha), ['src/a.js', 'src/new.js']);
    assert.equal(git(['diff', '--cached', '--name-only'], dir), 'src/b.js');
  });

  it('keeps an approval over the commit of another card, unless that commit touched a reviewed file', async () => {
    await review(a, ['src/a.js', 'src/new.js']);
    await review(b, ['src/b.js']);
    let first = await copies.commit(b, b.metadata.commitApproval);
    record(b, first);
    let carried = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(carried.ok, true, carried.reason);
    assert.ok(carried.carriedFrom);
    assert.equal(git(['show', 'HEAD:src/b.js'], dir), 'b2');
    record(a, carried);

    await copies.hold(a, ['src/a.js']);
    writeFiles(dir, { 'src/a.js': 'a3\n' });
    await review(a, ['src/a.js']);
    git(['commit', '-q', '--only', '-m', 'by hand', 'src/a.js'], dir);
    writeFiles(dir, { 'src/a.js': 'a4\n' });
    git(['commit', '-q', '--only', '-m', 'by hand again', 'src/a.js'], dir);
    writeFiles(dir, { 'src/a.js': 'a3\n' });
    let refused = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /changed a reviewed file after the review/);
  });

  it('refuses content that changed after the approval', async () => {
    await review(a, ['src/a.js', 'src/new.js']);
    writeFiles(dir, { 'src/a.js': 'later\n' });
    let head = git(['rev-parse', 'HEAD'], dir);
    assert.match((await copies.commit(a, a.metadata.commitApproval)).reason, /changed after the approval/);
    assert.equal(git(['rev-parse', 'HEAD'], dir), head);
  });

  it('finds a commit that landed before it was recorded, also after another commit', async () => {
    await review(a, ['src/a.js', 'src/new.js']);
    await review(b, ['src/b.js']);
    assert.equal(await copies.landed(a, a.metadata.commitApproval), null);
    let first = await copies.commit(a, a.metadata.commitApproval);
    // The process ended here: nothing was recorded, and the index still shows the old commit.
    git(['read-tree', `${first.sha}^`], dir);
    assert.equal((await copies.commit(b, b.metadata.commitApproval)).ok, true);
    assert.equal(await copies.landed(a, a.metadata.commitApproval), first.sha);
    let again = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(again.sha, first.sha);
    assert.equal(git(['rev-list', '--count', 'main..HEAD'], dir), '2');
    assert.equal(git(['status', '--porcelain', '--', 'src/a.js', 'src/new.js'], dir), '');
  });

  it('commits two cards at the same time one after the other', async () => {
    await review(a, ['src/a.js', 'src/new.js']);
    await review(b, ['src/b.js']);
    let commits = await Promise.all([copies.commit(a, a.metadata.commitApproval), copies.commit(b, b.metadata.commitApproval)]);
    assert.deepEqual(commits.map(commit => commit.ok), [true, true], JSON.stringify(commits));
    assert.equal(git(['status', '--porcelain'], dir), '');
    assert.equal(git(['log', '--merges', '--oneline'], dir), '');
  });

  it('shows the hooks of the repository only the files of the card', async () => {
    let seen = path.join(place.root, 'seen');
    installHook('pre-commit', `git diff --cached --name-only > '${seen}'`);
    installHook('commit-msg', 'grep -q "^fix: " "$1" || { echo "only fixes now"; exit 1; }');
    await review(a, ['src/a.js', 'src/new.js']);
    assert.equal((await copies.commit(a, a.metadata.commitApproval)).ok, true);
    assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split('\n'), ['src/a.js', 'src/new.js']);

    await review(b, ['src/b.js'], 'feat: change b');
    let refused = await copies.commit(b, b.metadata.commitApproval);
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /only fixes now/);
    assert.equal(read(dir, 'src/b.js'), 'b2\n');
  });

  it('takes a commit back when a hook changed its content, and keeps the state of all cards', async () => {
    installHook('pre-commit', 'printf "hooked\\n" > src/a.js && git add src/a.js && printf "lost\\n" > src/b.js');
    await review(a, ['src/a.js', 'src/new.js']);
    let head = git(['rev-parse', 'HEAD'], dir);
    let refused = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(refused.ok, false);
    assert.equal(git(['rev-parse', 'HEAD'], dir), head);
    let [saved] = git(['for-each-ref', '--format=%(refname)', 'refs/agent-portal/shared-copy/'], dir).split('\n');
    assert.equal(git(['show', `${saved}:src/b.js`], dir), 'b2', 'what the hook overwrote is in the saved state');
    assert.deepEqual([read(dir, 'src/a.js'), read(dir, 'src/b.js')], ['hooked\n', 'lost\n'], 'nothing is written back');
  });

  it('keeps the revision of a card while others edit and commit', async () => {
    let before = await revision(a);
    writeFiles(dir, { 'src/b.js': 'b3\n', 'src/c.js': 'c2\n' });
    await review(b, ['src/b.js']);
    record(b, await copies.commit(b, b.metadata.commitApproval));
    assert.equal(await revision(a), before);
    writeFiles(dir, { 'src/new.js': 'other\n' });
    assert.notEqual(await revision(a), before);
  });

  it('is not kept from its commit by changes Git cannot save, and names them', async () => {
    writeFiles(dir, { 'gone.txt': 'x\n', 'locked.txt': 'x\n', 'inner/note.txt': 'x\n' });
    git(['add', 'gone.txt'], dir);
    fs.rmSync(path.join(dir, 'gone.txt'));
    fs.chmodSync(path.join(dir, 'locked.txt'), 0);
    git(['init', '-q', 'inner'], dir);
    await review(a, ['src/a.js', 'src/new.js']);
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(commit.ok, true, commit.reason);
    assert.deepEqual([...commit.unsaved].sort(), ['inner/', 'locked.txt']);
    assert.equal(git(['show', `${commit.saved}:src/b.js`], dir), 'b2', 'the other changes are saved');
  });

  it('lands after another commit ended before the index was refreshed', async () => {
    await copies.hold(b, ['src/c.js']);
    fs.rmSync(path.join(dir, 'src/c.js'));
    await review(b, ['src/b.js', 'src/c.js']);
    let before = git(['rev-parse', 'HEAD'], dir);
    record(b, await copies.commit(b, b.metadata.commitApproval));
    git(['read-tree', before], dir);
    await review(a, ['src/a.js', 'src/new.js']);
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(commit.ok, true, commit.reason);
    assert.deepEqual(filesOf(commit.sha), ['src/a.js', 'src/new.js']);
  });

  it('refuses an approval whose base is no longer in the branch', async () => {
    await review(a, ['src/a.js', 'src/new.js']);
    git(['commit', '-q', '--amend', '--only', '-m', 'another base'], dir);
    assert.match((await copies.commit(a, a.metadata.commitApproval)).reason, /no longer contains the reviewed base/);
  });

  it('takes a commit with other content of the same files for another commit', async () => {
    await review(a, ['src/a.js', 'src/new.js']);
    writeFiles(dir, { 'src/a.js': 'other\n' });
    git(['add', 'src/new.js'], dir);
    git(['commit', '-q', '--only', '-m', `fix: change a\n\nCard: ${cardAlias('a')}`, 'src/a.js', 'src/new.js'], dir);
    assert.equal(await copies.landed(a, a.metadata.commitApproval), null);
  });

  it('stages nothing outside its list', async () => {
    let staged = await withScratchIndex(dir, async env => {
      execFileSync('git', ['add', 'src/b.js'], { cwd: dir, env: { ...process.env, ...env } });
      return stageOnly(dir, ['src/a.js'], env);
    }, { fromHead: true });
    assert.equal(staged.value.ok, false);
    assert.match(staged.value.reason, /outside the list.*src\/b\.js/);
  });

  it('says on which branch earlier edits stay that the commit does not hold', async () => {
    fixture.paused.add('b');
    await copies.hold(a, ['src/b.js']);
    fixture.paused.delete('b');
    copies.release(b);
    assert.match(fixture.notes.at(-1).detail, /src\/b\.js.*agent-portal-parked/);
  });

  it('tells an idle card that its file changed during a commit, and names the saved content', async () => {
    let script = path.join(place.root, 'format.sh');
    fs.writeFileSync(script, '#!/bin/sh\nfor file in src/*.js; do echo "// formatted" >> "$file"; done\n', { mode: 0o755 });
    endUserConfig = userGitConfig(place.root, [['hook.format.command', script], ['hook.format.event', 'pre-commit']]);
    let c = await fixture.card('c');
    await copies.hold(c, ['src/c.js']);
    fixture.running.add('c');
    await review(a, ['src/a.js', 'src/new.js']);
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(commit.ok, true, commit.reason);
    assert.equal(read(dir, 'src/b.js'), 'b2\n// formatted\n');
    assert.deepEqual(fixture.notes.map(note => note.cardId).sort(), ['a', 'b'], 'the file of the card that runs is not reported');
    let { detail } = fixture.notes.find(note => note.cardId === 'b');
    assert.match(detail, new RegExp(`src/b\\.js.*${commit.saved}`));
    assert.equal(git(['show', `${commit.saved}:src/b.js`], dir), 'b2');
  });

  it('keeps a landed commit when the comparison after it fails, and sends the notes it has', async () => {
    installHook('pre-commit', 'for file in src/*.js; do echo "// formatted" >> "$file"; done');
    let c = await fixture.card('c');
    await copies.hold(c, ['src/c.js']);
    await review(a, ['src/a.js', 'src/new.js']);
    let head = git(['rev-parse', 'HEAD'], dir);
    fixture.running.has = id => {
      if (id === 'c' && git(['rev-parse', 'HEAD'], dir) !== head) throw new Error('the runs cannot be read');
      return false;
    };
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(commit.ok, true, commit.reason);
    assert.ok(fixture.notes.some(note => note.cardId === 'b'));
  });

  it('does not report the file of a card whose run starts during the commit', async () => {
    installHook('pre-commit', 'echo "// edited" >> src/b.js');
    await review(a, ['src/a.js', 'src/new.js']);
    let head = git(['rev-parse', 'HEAD'], dir);
    fixture.running.has = id => id === 'b' && git(['rev-parse', 'HEAD'], dir) !== head;
    assert.equal((await copies.commit(a, a.metadata.commitApproval)).ok, true);
    assert.deepEqual(fixture.notes, []);
  });

  // The next edit run of a card and its end, with what it does.
  async function editRun(card, files, edit) {
    fixture.running.add(card.id);
    assert.equal((await copies.hold(card, files)).granted, true);
    assert.equal(await copies.startRun(card, { runId: `run-${card.id}`, edits: true, files }), null);
    edit();
    await copies.settleRuns(() => true);
    fixture.running.delete(card.id);
  }

  it('gives up a new file that Git ignores since, tells the card once, and keeps no other card waiting', async () => {
    let c = await fixture.card('c');
    await editRun(c, ['src/c.js'], () => writeFiles(dir, { 'src/c.js': 'c2\n', 'coverage.json': 'one\n' }));
    assert.deepEqual(copies.heldFiles(c), ['src/c.js', 'coverage.json']);
    fixture.notes.length = 0;
    await editRun(c, ['src/c.js'], () => writeFiles(dir, { '.gitignore': 'dist/\ncoverage.json\n' }));
    assert.deepEqual(copies.heldFiles(c).sort(), ['.gitignore', 'src/c.js']);
    assert.equal(read(dir, 'coverage.json'), 'one\n');
    let told = fixture.notes.filter(note => /ignores/.test(note.detail));
    assert.deepEqual(told.map(note => note.cardId), ['c']);
    let [, saved] = told[0].detail.match(/coverage\.json \(saved in commit ([0-9a-f]{40})\)/);
    assert.equal(git(['show', `${saved}:coverage.json`], dir), 'one');

    let key = await revision(c);
    await editRun(c, ['src/c.js'], () => writeFiles(dir, { 'coverage.json': 'two\n' }));
    assert.equal(await revision(c), key, 'the file made again is no change of the card');
    assert.deepEqual(copies.heldFiles(c).sort(), ['.gitignore', 'src/c.js']);
    assert.equal(fixture.notes.filter(note => /ignores/.test(note.detail)).length, 1);
    assert.equal((await review(c, ['src/c.js', '.gitignore'])).committable, true);

    fixture.paused.add('c');
    assert.equal((await copies.hold(b, ['src/c.js'])).granted, true);
    assert.deepEqual(copies.heldFiles(c), []);
    assert.equal(read(dir, 'coverage.json'), 'two\n');
  });

  it('commits without a held file that Git ignores since, and names one it cannot save', async () => {
    await copies.hold(a, ['notes.txt']);
    writeFiles(dir, { 'notes.txt': 'mine\n' });
    fs.appendFileSync(path.join(place.repo, '.git/info/exclude'), 'notes.txt\n');
    fs.chmodSync(path.join(dir, 'notes.txt'), 0);
    assert.equal((await review(a, ['src/a.js', 'src/new.js'])).committable, true);
    assert.equal((await copies.commit(a, a.metadata.commitApproval)).ok, true);
    assert.deepEqual(copies.heldFiles(a), ['src/a.js', 'src/new.js']);
    assert.match(fixture.notes[0].detail, /notes\.txt \(not saved\)/);
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
  });

  it('keeps a tracked file with an ignore rule, and the files of a run that works', async () => {
    fs.appendFileSync(path.join(place.repo, '.git/info/exclude'), 'src/b.js\nsrc/new.js\n');
    await copies.startRun(a, { runId: 'run-a', edits: true, files: ['src/a.js'] });
    fixture.running.add('a');
    assert.match((await review(b, [])).reason, /src\/b\.js/);
    assert.deepEqual([copies.heldFiles(a), copies.heldFiles(b)], [['src/a.js', 'src/new.js'], ['src/b.js']]);
    fixture.running.delete('a');
    assert.equal((await review(b, ['src/b.js'])).committable, true);
    assert.deepEqual(copies.heldFiles(a), ['src/a.js']);
  });

  // What a hook installed now has to leave alone: the files, the index and the branch.
  function present() {
    let files = ['src/a.js', 'src/new.js', 'src/b.js', 'src/c.js'].map(file => read(dir, file));
    return [files, git(['ls-files', '--stage'], dir), git(['rev-parse', 'HEAD'], dir), git(['status', '--porcelain'], dir)];
  }

  async function refusesHook(name) {
    let before = present();
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.deepEqual(present(), before);
    assert.equal(commit.ok, false);
    assert.ok(commit.reason.includes(name), commit.reason);
    assert.match(commit.reason, /A person has to remove it, or set the project back to own copies/);
    assert.ok(commit.reason.includes(commit.saved));
    assert.equal(git(['show', `${commit.saved}:src/a.js`], dir), 'a2');
    assert.deepEqual(copies.heldFiles(a), ['src/a.js', 'src/new.js']);
  }

  it('refuses the commit when the repository got a hook of its own after the cards started', async () => {
    let c = await fixture.card('c');
    await copies.hold(c, ['src/c.js']);
    writeFiles(dir, { 'src/c.js': 'c2\n' });
    await review(a, ['src/a.js', 'src/new.js']);
    let hook = path.join(place.repo, '.git/hooks/pre-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\nunset GIT_INDEX_FILE\ngit checkout HEAD -- .\n', { mode: 0o755 });
    await refusesHook('(pre-commit)');
    fs.rmSync(hook);
    for (let event of ['pre-commit', 'post-commit']) {
      git(['config', 'hook.team.command', 'env -u GIT_INDEX_FILE git checkout HEAD -- .'], place.repo);
      git(['config', 'hook.team.event', event], place.repo);
      await refusesHook(`(hook.team.event=${event})`);
      git(['config', '--remove-section', 'hook.team'], place.repo);
    }
    // A folder that only the copy has.
    git(['config', 'core.hooksPath', '.husky'], place.repo);
    fs.appendFileSync(path.join(place.repo, '.git/info/exclude'), '.husky/\n');
    fs.mkdirSync(path.join(dir, '.husky'));
    fs.writeFileSync(path.join(dir, '.husky/commit-msg'), '#!/bin/sh\n', { mode: 0o755 });
    await refusesHook('(commit-msg)');
    fs.rmSync(path.join(dir, '.husky/commit-msg'));
    assert.equal((await copies.commit(a, a.metadata.commitApproval)).ok, true);
  });

  it('reports a landed commit when the index stays locked, and refreshes it when the commit is found again', async () => {
    await review(a, ['src/a.js', 'src/new.js']);
    let lock = path.join(git(['rev-parse', '--absolute-git-dir'], dir), 'index.lock');
    fs.writeFileSync(lock, '');
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(commit.ok, true, commit.reason);
    assert.equal(git(['rev-parse', 'HEAD'], dir), commit.sha);
    assert.equal((await copies.commit(a, a.metadata.commitApproval)).sha, commit.sha, 'also while the lock is there');
    fs.rmSync(lock);
    assert.match(git(['status', '--porcelain'], dir), /src\/a\.js/);
    assert.equal(await copies.landed(a, a.metadata.commitApproval), commit.sha);
    assert.equal(git(['status', '--porcelain'], dir), 'M src/b.js');
  });

  it('keeps a landed commit when a card cannot be told about its changed file', async () => {
    installHook('pre-commit', 'for file in src/*.js; do echo "// formatted" >> "$file"; done');
    let c = await fixture.card('c');
    await copies.hold(c, ['src/c.js']);
    await review(a, ['src/a.js', 'src/new.js']);
    let told = [];
    fixture.notes.push = note => {
      told.push(note.cardId);
      throw new Error('the board is closed');
    };
    let commit = await copies.commit(a, a.metadata.commitApproval);
    assert.equal(commit.ok, true, commit.reason);
    assert.deepEqual(told.sort(), ['a', 'b', 'c'], 'each card is tried');
  });
});
