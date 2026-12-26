import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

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
});
