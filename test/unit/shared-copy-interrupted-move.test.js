import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { copiesReport } from '../../src/node/shared-copy/copies-report.js';
import { git, read, sharedFixture, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';

let place;
let fixture;
let dir;
let old;

function newBase(files) {
  writeFiles(place.repo, files);
  git(['add', '-A'], place.repo);
  git(['commit', '-qm', 'feat: newer base'], place.repo);
  return git(['rev-parse', 'HEAD'], place.repo);
}

// Git runs the filter when it writes the last file, and the filter ends Git with the signal.
function endGitBy(signal) {
  git(['config', 'filter.stop.smudge', `kill -${signal} $PPID; cat`], place.repo);
}

function endInterruption() {
  git(['config', '--unset', 'filter.stop.smudge'], place.repo);
}

function lockFile() {
  return path.join(git(['rev-parse', '--absolute-git-dir'], dir), 'index.lock');
}

function status() {
  return git(['status', '--porcelain', '--untracked-files=all'], dir);
}

async function start(id) {
  let made = await fixture.copies.ensure({ id, projectId: 'demo', metadata: {} }, place.repo);
  assert.ok('record' in made, made.error);
  return { gap: fixture.copies.records()[0].baseGap, text: made.notice?.text ?? '' };
}

beforeEach(async () => {
  place = temporaryRepo({ '.gitattributes': 'z*.txt filter=stop\n', 'z.txt': 'z1\n', 'gone.txt': 'old\n' });
  fixture = sharedFixture(place);
  dir = (await fixture.card('a')).metadata.worktree.path;
  old = git(['rev-parse', 'HEAD'], dir);
});

afterEach(() => fixture.close());

describe('move of the shared copy to its base that was interrupted', () => {
  it('names a killed move and its lock, lets nobody claim its files, and goes on when the lock is gone', async () => {
    git(['rm', '-q', 'gone.txt'], place.repo);
    let base = newBase({ 'src/b.js': 'newer\n', 'src/new.js': 'new\n', 'znew.txt': 'new\n' });
    endGitBy('KILL');
    let { gap, text } = await start('b');
    assert.equal(git(['rev-parse', 'HEAD'], dir), old);
    assert.equal(read(dir, 'src/b.js'), 'newer\n', 'the move had begun');
    assert.equal(gap.reason, 'interrupted');
    assert.ok(text.includes(lockFile()));
    endInterruption();

    assert.equal((await start('c')).gap.reason, 'interrupted');
    assert.ok(fs.existsSync(lockFile()), 'the lock can be of a living process');
    assert.equal(read(dir, 'src/b.js'), 'newer\n', 'nothing is touched while it is there');
    let claim = await fixture.copies.hold(fixture.cards.get('a'), ['src/b.js']);
    assert.equal(claim.granted, false);
    assert.match(claim.reason, /interrupted move/);
    assert.doesNotMatch(claim.reason, /adopt/);

    fs.rmSync(lockFile());
    assert.equal((await start('d')).gap, null);
    assert.deepEqual([git(['rev-parse', 'HEAD'], dir), status()], [base, '']);
    assert.equal((await fixture.copies.hold(fixture.cards.get('a'), ['src/b.js'])).granted, true);
  });

  it('sets back only what is exactly the content of the base, and names the rest', async () => {
    newBase({ 'src/a.js': 'newer\n', 'src/b.js': 'newer\n', 'src/new.js': 'new\n', 'z.txt': 'z2\n' });
    endGitBy('KILL');
    await start('b');
    endInterruption();
    fs.rmSync(lockFile());
    writeFiles(dir, { 'src/b.js': 'edited since\n' });
    let { gap, text } = await start('c');
    assert.deepEqual([gap.reason, gap.files], ['interrupted', ['src/b.js', 'z.txt']]);
    assert.match(text, /src\/b\.js, z\.txt unfinished.*no card claims it/);
    assert.doesNotMatch(text, /no card holds/);
    assert.deepEqual([read(dir, 'src/a.js'), read(dir, 'src/b.js'), fs.existsSync(path.join(dir, 'src/new.js'))], ['a1\n', 'edited since\n', false]);

    writeFiles(dir, { 'src/b.js': 'b1\n', 'z.txt': 'z1\n', 'src/c.js': 'of someone\n' });
    let after = await start('d');
    assert.deepEqual([after.gap.reason, after.gap.files], ['changed', ['src/c.js']], 'a file outside the move is no part of it');
  });

  it('leaves the copy as it was when Git is ended and could clean up its lock', async () => {
    let base = newBase({ 'src/b.js': 'newer\n', 'src/new.js': 'new\n', 'znew.txt': 'new\n' });
    endGitBy('TERM');
    assert.equal((await start('b')).gap.reason, 'failed');
    assert.deepEqual([git(['rev-parse', 'HEAD'], dir), status(), read(dir, 'src/b.js')], [old, '', 'b1\n']);
    endInterruption();
    assert.equal((await start('c')).gap, null);
    assert.equal(git(['rev-parse', 'HEAD'], dir), base);
  });

  // The interrupted move goes to a merge commit, which only the mark names.
  async function killedMerge() {
    writeFiles(dir, { 'src/c.js': 'of the card\n' });
    git(['commit', '-qam', 'fix: change c'], dir);
    old = git(['rev-parse', 'HEAD'], dir);
    let base = newBase({ 'src/b.js': 'newer\n', 'znew.txt': 'new\n' });
    endGitBy('KILL');
    await start('b');
    endInterruption();
    fs.rmSync(lockFile());
    return base;
  }

  it('keeps the commit of the move from the collection of Git until the move has ended', async () => {
    let base = await killedMerge();
    git(['-c', 'gc.reflogExpireUnreachable=now', 'gc', '-q', '--prune=now'], place.repo);
    assert.equal((await start('c')).gap, null);
    assert.deepEqual(git(['show', '-s', '--format=%P', 'HEAD'], dir).split(' '), [old, base]);
    assert.equal(git(['for-each-ref', 'refs/agent-portal/base-move'], place.repo), '');
  });

  it('goes on without the commit of the move: names the mark, and refuses only the changed files', async () => {
    await killedMerge();
    if (git(['for-each-ref', 'refs/agent-portal/base-move'], place.repo)) git(['update-ref', '-d', 'refs/agent-portal/base-move'], place.repo);
    git(['prune', '--expire=now'], place.repo);
    let mark = path.join(path.dirname(lockFile()), 'agent-portal-base-move.json');
    let { gap, text } = await start('c');
    assert.deepEqual([gap.reason, gap.files], ['interrupted', ['src/b.js']]);
    assert.ok(text.includes(mark));
    assert.equal(read(dir, 'src/b.js'), 'newer\n', 'nothing proves whose it is');
    let c = await fixture.card('c');
    assert.equal((await fixture.copies.hold(c, ['src/a.js'])).granted, true);
    let claim = await fixture.copies.hold(c, ['src/b.js']);
    assert.equal(claim.granted, false);
    assert.doesNotMatch(claim.reason, /adopt/);
    fixture.copies.release(c);

    git(['restore', '--', 'src/b.js'], dir);
    assert.equal((await start('d')).gap, null);
    assert.equal(fs.existsSync(mark), false, 'without a change the mark means nothing');
  });

  it('sets the files back also when the base went back to the commit of the copy', async () => {
    newBase({ 'src/b.js': 'newer\n', 'z.txt': 'z2\n' });
    endGitBy('KILL');
    await start('b');
    endInterruption();
    git(['reset', '-q', '--hard', old], place.repo);
    assert.match((await start('c')).text, /index\.lock/);
    fs.rmSync(lockFile());
    let { gap, text } = await start('d');
    assert.deepEqual([gap.reason, gap.files, gap.behind], ['interrupted', ['z.txt'], 0]);
    assert.match(text, /z\.txt unfinished/);
    assert.equal(read(dir, 'src/b.js'), 'b1\n');
    let report = await copiesReport(fixture.copies.records()[0], { runsIn: () => [], now: Date.now() });
    assert.match(report.warnings.join('\n'), /z\.txt unfinished/);
    writeFiles(dir, { 'z.txt': 'z1\n' });
    assert.equal((await start('e')).gap, null);
  });
});
