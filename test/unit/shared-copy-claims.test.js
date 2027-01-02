import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { parkFiles, saveState, unparkFiles } from '../../src/node/shared-copy/copy-files.js';
import { withoutClaims } from '../../src/node/shared-copy/file-claims.js';
import { git, read, sharedFixture, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';

let place;
let fixture;
let copies;

beforeEach(() => {
  place = temporaryRepo();
  fixture = sharedFixture(place);
  copies = fixture.copies;
});

afterEach(() => fixture.close());

describe('files of a shared copy', () => {
  it('gives cards one copy, and only an overlap of files makes a card wait', async () => {
    let [a, b, c] = [await fixture.card('a'), await fixture.card('b'), await fixture.card('c')];
    assert.equal(a.metadata.worktree.path, b.metadata.worktree.path);
    assert.equal(git(['worktree', 'list'], place.repo).split('\n').length, 2);
    fixture.running.add('a').add('b');

    assert.equal((await copies.hold(a, ['src/a.js', 'src/new.js'])).granted, true);
    assert.equal((await copies.hold(b, ['src/b.js'])).granted, true);
    let refused = await copies.hold(c, ['src/c.js', 'src/a.js']);
    assert.equal(refused.kind, 'wait');
    assert.match(refused.reason, /src\/a\.js \(card a\)/);
    assert.deepEqual(copies.heldFiles(c), [], 'none of the files is held when one is not free');

    let claims = JSON.parse(fs.readFileSync(copies.guardScope(a).claimsFile, 'utf8')).cards;
    assert.deepEqual(claims, { a: ['src/a.js', 'src/new.js'], b: ['src/b.js'] });
  });

  it('never gives one file to two cards that ask at the same time', async () => {
    let cards = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(id => fixture.card(id)));
    cards.forEach(card => fixture.running.add(card.id));
    let answers = await Promise.all(cards.map(card => copies.hold(card, ['src/a.js'])));
    assert.equal(answers.filter(answer => answer.granted).length, 1);
    assert.equal(git(['worktree', 'list'], place.repo).split('\n').length, 2);
  });

  it('refuses folders, patterns, ignored files, files outside and another letter case', async () => {
    let card = await fixture.card('a');
    fs.symlinkSync('src', path.join(card.metadata.worktree.path, 'linked'));
    for (let file of ['src', 'src/*.js', 'dist/a.js', '../repo/src/a.js', 'linked/a.js', '.git/config']) {
      let answer = await copies.hold(card, [file]);
      assert.equal(answer.kind, 'refused', file);
    }
    if (process.platform === 'darwin') assert.equal((await copies.hold(card, ['src/A.js'])).kind, 'refused');
  });

  it('refuses a cycle with its cards, and takes files that an idle holder did not change', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    fixture.running.add('a').add('b');
    await copies.hold(a, ['src/a.js']);
    await copies.hold(b, ['src/b.js']);
    assert.equal((await copies.hold(a, ['src/b.js'])).kind, 'wait');
    let answer = await copies.hold(b, ['src/a.js']);
    assert.equal(answer.kind, 'cycle');
    assert.match(answer.reason, /Cards b, a|Cards a, b/);

    fixture.running.delete('a');
    assert.equal((await copies.hold(b, ['src/a.js'])).granted, true, 'a does not run and changed nothing');
  });

  it('keeps the changed files of an idle card', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    await copies.hold(a, ['src/a.js']);
    writeFiles(a.metadata.worktree.path, { 'src/a.js': 'a2\n' });
    assert.equal((await copies.hold(b, ['src/a.js'])).kind, 'wait');
    assert.equal(read(a.metadata.worktree.path, 'src/a.js'), 'a2\n');
  });

  it('parks the files of a paused card and brings back every byte', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    let bytes = Buffer.from([0, 1, 13, 10, 255, 10]);
    await copies.hold(a, ['src/a.js', 'src/new.bin', 'src/c.js', 'run.sh']);
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new.bin': bytes, 'run.sh': '#!/bin/sh\n' });
    fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
    fs.rmSync(path.join(dir, 'src/c.js'));
    fixture.paused.add('a');

    assert.equal((await copies.hold(b, ['src/a.js'])).granted, true);
    assert.equal(git(['status', '--porcelain'], dir), '', 'the copy holds nothing of the paused card');
    let [parked] = copies.records()[0].parked;
    assert.equal(git(['show', `${parked.branch}:src/a.js`], dir), 'a2');

    copies.release(b);
    fixture.paused.delete('a');
    assert.equal((await copies.hold(a, ['src/a.js'])).granted, true);
    assert.equal(read(dir, 'src/a.js'), 'a2\n');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'src/new.bin')), bytes);
    assert.equal(fs.statSync(path.join(dir, 'run.sh')).mode & 0o100, 0o100);
    assert.equal(fs.existsSync(path.join(dir, 'src/c.js')), false);
    assert.deepEqual(copies.records()[0].parked, []);
  });

  it('leaves a parked file for the card to merge when another card committed it meanwhile', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n' });
    fixture.paused.add('a');
    await copies.hold(b, ['src/a.js']);
    writeFiles(dir, { 'src/a.js': 'b was here\n' });
    git(['commit', '-qam', 'the other card'], dir);
    copies.release(b);
    fixture.paused.delete('a');

    assert.equal((await copies.hold(a, ['src/a.js'])).granted, true);
    assert.equal(read(dir, 'src/a.js'), 'b was here\n');
    let { merge } = await copies.brief(a);
    assert.deepEqual(merge.map(entry => entry.paths), [['src/a.js']]);
    assert.equal(git(['show', `${merge[0].branch}:src/a.js`], dir), 'a2');
  });

  it('gives a paused card nothing in the index either', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js', 'src/new.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new.js': 'new\n' });
    git(['add', 'src/a.js', 'src/new.js'], dir);
    fixture.paused.add('a');
    assert.equal((await copies.hold(b, ['src/a.js'])).granted, true);
    assert.equal(git(['status', '--porcelain'], dir), '');
    let [parked] = copies.records()[0].parked;
    assert.equal(git(['show', `${parked.branch}:src/a.js`], dir), 'a2');
  });

  it('leaves files it cannot save byte for byte, and makes no branch for them', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    fs.appendFileSync(path.join(place.repo, '.git/info/attributes'), '*.js text eol=crlf\n');
    writeFiles(dir, { 'src/a.js': 'a2\r\n' });
    fixture.paused.add('a');
    for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await copies.hold(b, ['src/a.js'])).kind, 'wait');
    assert.equal(read(dir, 'src/a.js'), 'a2\r\n');
    assert.deepEqual(copies.heldFiles(a), ['src/a.js']);
    assert.equal(git(['branch', '--list', 'agent-portal-parked/*'], dir), '');
  });

  it('parks the other files when Git does not keep one, and frees them', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js', 'src/b.js', 'src/c.js', 'src/new.js']);
    fs.appendFileSync(path.join(place.repo, '.git/info/attributes'), 'src/b.js text eol=crlf\n');
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/b.js': 'b2\r\n', 'src/new.js': 'new\n' });
    fixture.paused.add('a');
    assert.equal((await copies.hold(b, ['src/a.js', 'src/c.js'])).granted, true);
    assert.deepEqual(copies.heldFiles(a), ['src/b.js']);
    assert.deepEqual([read(dir, 'src/a.js'), read(dir, 'src/b.js')], ['a1\n', 'b2\r\n']);
    let [{ branch, paths }] = copies.records()[0].parked;
    assert.deepEqual(paths, ['src/a.js', 'src/new.js']);
    assert.equal(git(['show', `${branch}:src/a.js`], dir), 'a2');
    assert.equal((await copies.hold(b, ['src/b.js'])).kind, 'wait');
  });

  it('parks nothing when a run of the card starts meanwhile', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n' });
    fixture.paused.add('a');
    let asked = 0;
    fixture.running.has = id => id === 'a' && ++asked > 1;
    await assert.rejects(copies.hold(b, ['src/a.js']), /a run of card a has started/);
    assert.equal(read(dir, 'src/a.js'), 'a2\n', 'the branch is recorded before a file changes');
    assert.deepEqual(copies.heldFiles(a), ['src/a.js']);
  });

  it('brings parked files back beside one whose place is taken, and leaves what stands there', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js', 'src/new', 'src/more.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new': 'new\n', 'src/more.js': 'more\n' });
    fixture.paused.add('a');
    await copies.hold(b, ['src/a.js']);
    copies.release(b);
    fixture.paused.delete('a');
    writeFiles(dir, { 'src/new/note.txt': 'of a person\n' });
    assert.equal((await copies.hold(a, ['src/a.js'])).granted, true);
    assert.deepEqual([read(dir, 'src/a.js'), read(dir, 'src/more.js')], ['a2\n', 'more\n']);
    assert.equal(read(dir, 'src/new/note.txt'), 'of a person\n');
    assert.deepEqual((await copies.brief(a)).merge.map(entry => entry.paths), [['src/new']]);
  });

  it('waits for a busy index when parked files come back', async () => {
    let a = await fixture.card('a');
    let dir = a.metadata.worktree.path;
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new': 'new\n' });
    let { parked } = await parkFiles({ dir, paths: ['src/a.js', 'src/new'], branch: 'parked', message: 'park', onSaved: () => {} });
    // Another command also put a folder where a file was.
    writeFiles(dir, { 'src/new/note.txt': 'of a person\n' });
    let lock = path.join(git(['rev-parse', '--absolute-git-dir'], dir), 'index.lock');
    fs.writeFileSync(lock, '');
    setTimeout(() => fs.rmSync(lock), 300);
    assert.deepEqual(await unparkFiles({ dir, parked }), ['src/new']);
    assert.equal(read(dir, 'src/a.js'), 'a2\n');
    assert.equal(read(dir, 'src/new/note.txt'), 'of a person\n');
  });

  it('saves and parks more paths than fit in the arguments of one command', async () => {
    let a = await fixture.card('a');
    let dir = a.metadata.worktree.path;
    let folder = 'long-folder-name-'.repeat(12);
    let files = Array.from({ length: 6000 }, (_, index) => `${folder}/${folder}${index}.txt`);
    fs.mkdirSync(path.join(dir, folder));
    for (let file of files) fs.writeFileSync(path.join(dir, file), file);
    assert.deepEqual((await saveState(dir, 1)).unsaved, []);
    let answer = await parkFiles({ dir, paths: files, branch: 'parked', message: 'park', onSaved: () => {} });
    assert.equal(answer.parked?.paths.length, files.length, answer.reason);
    assert.equal(git(['status', '--porcelain'], dir), '');
    assert.deepEqual(await unparkFiles({ dir, parked: answer.parked }), []);
    assert.equal(read(dir, files.at(-1)), files.at(-1));
  });

  it('names only the holders a shortened wait still needs', () => {
    let claims = [{ path: 'one', cardId: 'a', at: 1 }, { path: 'two', cardId: 'b', at: 1 }, { path: 'three', cardId: 'a', at: 1 }];
    let record = { claims, waits: [{ cardId: 'c', paths: ['one', 'two'], holders: ['a', 'b'], at: 2 }] };
    assert.deepEqual(withoutClaims(record, 'a', ['one']).waits, [{ cardId: 'c', paths: ['two'], holders: ['b'], at: 2 }]);
  });

  it('keeps the claim of a card until its files are back when the index is locked', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    let lock = path.join(git(['rev-parse', '--absolute-git-dir'], dir), 'index.lock');
    await copies.hold(a, ['src/a.js', 'src/new.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new.js': 'new\n' });
    fixture.paused.add('a');
    fs.writeFileSync(lock, '');
    await assert.rejects(copies.hold(b, ['src/a.js']), /stays locked/);
    assert.deepEqual(copies.heldFiles(a), ['src/a.js', 'src/new.js']);
    assert.equal(git(['branch', '--list', 'agent-portal-parked/*'], dir), '', 'waiting for the index leaves no branch behind');
    fs.rmSync(lock);

    // The lock comes back between the record of the branch and the writing of the files.
    let asked = 0;
    fixture.running.has = id => {
      if (id === 'a' && ++asked === 2) fs.writeFileSync(lock, '');
      return false;
    };
    await assert.rejects(copies.hold(b, ['src/a.js'], { adopt: true }), /stays locked/);
    assert.equal(copies.records()[0].parked.length, 1);
    assert.equal(read(dir, 'src/a.js'), 'a2\n');
    assert.deepEqual(copies.heldFiles(a), ['src/a.js', 'src/new.js']);
    assert.match(await copies.startRun(a, { runId: 'run-a', edits: true, files: ['src/a.js'] }), /being parked/);
    fs.rmSync(lock);

    assert.equal((await copies.hold(b, ['src/a.js'])).granted, true);
    assert.equal(read(dir, 'src/a.js'), 'a1\n', 'b gets the file without the edit of a');
    assert.deepEqual(copies.heldFiles(a), []);
    copies.release(b);
    fixture.paused.delete('a');
    assert.equal((await copies.hold(a, ['src/a.js'])).granted, true);
    assert.deepEqual([read(dir, 'src/a.js'), read(dir, 'src/new.js')], ['a2\n', 'new\n']);
    assert.deepEqual(copies.records()[0].parked, []);
  });

  it('keeps the claim on a file that cannot be put back, and saves it once', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n' });
    fixture.paused.add('a');
    fs.chmodSync(path.join(dir, 'src'), 0o555);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await copies.hold(b, ['src/a.js'], { adopt: true })).kind, 'wait');
    } finally {
      fs.chmodSync(path.join(dir, 'src'), 0o755);
    }
    assert.deepEqual(copies.heldFiles(a), ['src/a.js']);
    assert.equal(copies.records()[0].parked.length, 1);
    fixture.paused.delete('a');
    assert.equal((await copies.hold(a, ['src/a.js'])).granted, true);
    assert.equal(read(dir, 'src/a.js'), 'a2\n');
    assert.deepEqual(copies.records()[0].parked, []);
  });

  it('tries a file that could not be put back again after some minutes, on the branch it already has', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n' });
    fixture.paused.add('a');
    let take = () => copies.hold(b, ['src/a.js'], { adopt: true });
    fs.chmodSync(path.join(dir, 'src'), 0o555);
    try {
      assert.equal((await take()).kind, 'wait');
      fixture.advance(11 * 60_000);
      assert.equal((await take()).kind, 'wait');
    } finally {
      fs.chmodSync(path.join(dir, 'src'), 0o755);
    }
    assert.equal((await take()).kind, 'wait', 'not at once');
    fixture.advance(11 * 60_000);
    assert.equal((await take()).granted, true);
    assert.equal(read(dir, 'src/a.js'), 'a1\n');
    let [parked, ...others] = copies.records()[0].parked;
    assert.deepEqual(others, []);
    let branches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], place.repo).split('\n');
    assert.deepEqual(branches.filter(name => !['main', 'agent-portal-shared'].includes(name)), [parked.branch]);
  });

  it('gives the newest content back when a file that cannot be put back returns to a parked one', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    fixture.paused.add('a');
    fs.chmodSync(path.join(dir, 'src'), 0o555);
    try {
      for (let content of ['x\n', 'y\n', 'x\n']) {
        fs.writeFileSync(path.join(dir, 'src/a.js'), content);
        assert.equal((await copies.hold(b, ['src/a.js'], { adopt: true })).kind, 'wait');
        fixture.advance(11 * 60_000);
      }
    } finally {
      fs.chmodSync(path.join(dir, 'src'), 0o755);
    }
    assert.equal((await copies.hold(b, ['src/a.js'], { adopt: true })).granted, true);
    copies.release(b);
    fixture.paused.delete('a');
    assert.equal((await copies.hold(a, ['src/a.js'])).granted, true);
    assert.equal(read(dir, 'src/a.js'), 'x\n');
    assert.deepEqual(copies.records()[0].parked, []);
  });

  it('tries files that cannot be parked together, and again only after a change', async () => {
    let a = await fixture.card('a');
    let dir = a.metadata.worktree.path;
    let files = Array.from({ length: 40 }, (_, index) => `src/crlf-${index}.txt`);
    await copies.hold(a, files);
    fs.appendFileSync(path.join(place.repo, '.git/info/attributes'), '*.txt text eol=crlf\n');
    writeFiles(dir, Object.fromEntries(files.map(file => [file, 'line\r\n'])));
    fixture.finished.add('a');
    let trace = path.join(place.root, 'trace.log');
    // Every attempt to save files ends with a tree.
    let attempts = async () => {
      fs.writeFileSync(trace, '');
      process.env.GIT_TRACE = trace;
      await copies.reconcile().finally(() => delete process.env.GIT_TRACE);
      return fs.readFileSync(trace, 'utf8').split('\n').filter(line => /built-in: git write-tree/.test(line)).length;
    };
    assert.equal(await attempts(), 1);
    assert.equal(await attempts(), 0);
    assert.deepEqual(copies.heldFiles(a), files);
    writeFiles(dir, { [files[0]]: 'line\n' });
    assert.equal(await attempts(), 2, 'one to find the files Git keeps, one for the branch');
    assert.deepEqual(copies.heldFiles(a), files.slice(1));
    assert.deepEqual(copies.records()[0].parked.map(entry => entry.paths), [[files[0]]]);
    assert.equal(await attempts(), 0);
  });

  it('gives out a file that only looks changed because the index is behind', async () => {
    let b = await fixture.card('b');
    let dir = b.metadata.worktree.path;
    let before = git(['rev-parse', 'HEAD'], dir);
    writeFiles(dir, { 'src/a.js': 'a2\n' });
    git(['commit', '-qam', 'landed'], dir);
    git(['read-tree', before], dir);
    let answer = await copies.hold(b, ['src/a.js']);
    assert.equal(answer.granted, true, answer.reason);
    assert.equal(git(['status', '--porcelain'], dir), '');
  });

  it('knows the files of an interrupted parking as those of the card', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js', 'src/new.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new.js': 'new\n' });
    fixture.paused.add('a');
    await copies.hold(b, ['src/a.js']);
    copies.release(b);
    // The process ended after the record and before the files were set back.
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/new.js': 'new\n' });
    fixture.paused.delete('a');
    assert.equal((await copies.hold(a, ['src/a.js'])).granted, true);
    assert.equal(read(dir, 'src/a.js'), 'a2\n');
    assert.deepEqual(copies.records()[0].parked, []);
  });

  it('keeps a file apart from a folder of its name and from its name in another letter case', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    fixture.running.add('a');
    await copies.hold(a, ['gen', 'src/New.js']);
    assert.equal((await copies.hold(b, ['gen/x.txt'])).kind, 'wait');
    if (process.platform === 'darwin') assert.equal((await copies.hold(b, ['src/new.js'])).kind, 'wait');
  });

  it('ends a wait with the file it is for', async () => {
    let [a, b, c] = [await fixture.card('a'), await fixture.card('b'), await fixture.card('c')];
    fixture.running.add('a').add('b');
    await copies.hold(a, ['src/a.js', 'src/new.js']);
    writeFiles(a.metadata.worktree.path, { 'src/new.js': 'new\n' });
    await copies.hold(b, ['src/b.js']);
    assert.equal((await copies.hold(b, ['src/a.js'])).kind, 'wait');
    fixture.running.delete('a');
    assert.equal((await copies.hold(c, ['src/a.js'])).granted, true, 'a does not run and did not change it');
    assert.equal((await copies.hold(a, ['src/b.js'])).kind, 'wait', 'b waits for c now, not for a');
  });

  it('parks the files of a closed card and keeps the copy', async () => {
    let a = await fixture.card('a');
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    writeFiles(dir, { 'src/a.js': 'a2\n' });
    fixture.finished.add('a');
    fixture.running.add('a');
    await copies.reconcile();
    assert.deepEqual(copies.heldFiles(a), ['src/a.js'], 'a worker that still runs keeps its files');
    fixture.running.delete('a');
    await copies.reconcile();
    assert.deepEqual(copies.heldFiles(a), []);
    assert.equal(read(dir, 'src/a.js'), 'a1\n');
    assert.equal(copies.records()[0].parked.length, 1);
  });
});

describe('changes outside the held files', () => {
  it('belong to the card when no other card edited, and to nobody otherwise', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    let dir = a.metadata.worktree.path;
    await copies.hold(a, ['src/a.js']);
    assert.equal(await copies.startRun(a, { runId: 'run-1', edits: true, files: ['src/a.js'] }), null);
    writeFiles(dir, { 'generated.txt': 'one\n' });
    await copies.settleRuns(id => id === 'run-1');
    assert.deepEqual(copies.heldFiles(a), ['src/a.js', 'generated.txt']);

    await copies.hold(b, ['src/b.js']);
    await copies.startRun(a, { runId: 'run-2', edits: true, files: ['src/a.js'] });
    await copies.startRun(b, { runId: 'run-3', edits: true, files: ['src/b.js'] });
    writeFiles(dir, { 'src/c.js': 'whose?\n' });
    await copies.settleRuns(() => true);
    let [entry] = copies.records()[0].unassigned;
    assert.equal(entry.path, 'src/c.js');
    assert.deepEqual([...entry.cards].sort(), ['a', 'b']);
    assert.equal(read(dir, 'src/c.js'), 'whose?\n', 'it is reported, not removed');
    assert.match(fixture.notes.at(-1).detail, /src\/c\.js/);

    let refused = await copies.hold(b, ['src/c.js']);
    assert.equal(refused.kind, 'refused');
    assert.match(refused.reason, /adopt=true/);
    assert.equal((await copies.hold(b, ['src/c.js'], { adopt: true })).granted, true);
    assert.deepEqual(copies.records()[0].unassigned, []);
  });

  it('belong to nobody after the run of a report card without files, also when it ran alone', async () => {
    let [report, code] = [await fixture.card('report', { deliverable: 'result' }), await fixture.card('code')];
    let dir = report.metadata.worktree.path;
    assert.match(await copies.startRun(code, { runId: 'run-0', edits: true, files: [] }), /no longer held/);
    assert.match(await copies.startRun(report, { runId: 'run-0', edits: true, files: ['src/a.js'] }), /src\/a\.js/, 'it named a file');
    assert.equal(await copies.startRun(report, { runId: 'run-1', edits: true, files: [] }), null);
    writeFiles(dir, { 'tmp/cards/report/report.md': 'findings\n', 'src/a.js': 'by a script\n' });
    await copies.settleRuns(() => true);
    let [record] = copies.records();
    assert.deepEqual([record.runs, record.claims], [[], []]);
    assert.deepEqual(record.unassigned.map(entry => [entry.path, entry.cards]), [['src/a.js', ['report']]]);
    assert.deepEqual(fixture.notes.map(note => note.cardId), ['report']);
    assert.match(fixture.notes[0].detail, /^src\/a\.js changed, and no card holds them/);
    assert.equal(await copies.hasWork(report), false);
  });

  it('do not start a run whose files went to another card', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    await copies.hold(a, ['src/a.js']);
    await copies.hold(b, ['src/a.js']);
    assert.match(await copies.startRun(a, { runId: 'run-1', edits: true, files: ['src/a.js'] }), /src\/a\.js/);
    assert.deepEqual(copies.records()[0].runs, []);
  });

  it('belong to nobody where another card holds a file of the folder name, and stop nothing', async () => {
    fixture.stateGraph.commit([{ op: 'set', path: 'workflowSharedCopies/broken', value: { id: 'broken', path: '/nowhere' } }], 'test');
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    await copies.hold(a, ['src/a.js']);
    await copies.hold(b, ['gen']);
    await copies.startRun(a, { runId: 'run-1', edits: true, files: ['src/a.js'] });
    writeFiles(a.metadata.worktree.path, { 'gen/x.txt': 'x\n' });
    await copies.settleRuns(() => true);
    let record = copies.records().find(item => item.id !== 'broken');
    assert.deepEqual(record.runs, []);
    assert.deepEqual(record.unassigned.map(entry => entry.path), ['gen/x.txt']);
    assert.match(fixture.notes.at(-1).detail, /gen\/x\.txt/);
  });

  it('are reported when they are in a file of a card that did not run', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    await copies.hold(a, ['src/a.js']);
    await copies.hold(b, ['src/b.js']);
    await copies.startRun(a, { runId: 'run-1', edits: true, files: ['src/a.js'] });
    writeFiles(a.metadata.worktree.path, { 'src/b.js': 'by the wrong card\n' });
    await copies.settleRuns(() => true);
    assert.match(fixture.notes.at(-1).detail, /src\/b\.js \(held by b\)/);
    assert.deepEqual(copies.heldFiles(b), ['src/b.js']);
  });

  it('take the name Git uses when a file is made in another letter case', { skip: process.platform !== 'darwin' }, async () => {
    let a = await fixture.card('a');
    await copies.hold(a, ['src/New.js']);
    await copies.startRun(a, { runId: 'run-1', edits: true, files: ['src/New.js'] });
    writeFiles(a.metadata.worktree.path, { 'src/new.js': 'new\n' });
    await copies.settleRuns(() => true);
    assert.deepEqual(copies.heldFiles(a), ['src/new.js']);
    assert.equal(await copies.hasWork(a), true);
  });

  it('do not keep a run from its start or end when one file cannot be read', async () => {
    let a = await fixture.card('a');
    let dir = a.metadata.worktree.path;
    writeFiles(dir, { 'secret.txt': 'x\n' });
    fs.chmodSync(path.join(dir, 'secret.txt'), 0);
    await copies.hold(a, ['src/a.js']);
    assert.equal(await copies.startRun(a, { runId: 'run-1', edits: true, files: ['src/a.js'] }), null);
    await copies.settleRuns(() => true);
    assert.deepEqual(copies.records()[0].runs, []);
  });
});
