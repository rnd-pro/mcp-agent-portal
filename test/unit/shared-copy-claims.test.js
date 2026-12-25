import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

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

  it('do not start a run whose files went to another card', async () => {
    let [a, b] = [await fixture.card('a'), await fixture.card('b')];
    await copies.hold(a, ['src/a.js']);
    await copies.hold(b, ['src/a.js']);
    assert.match(await copies.startRun(a, { runId: 'run-1', edits: true, files: ['src/a.js'] }), /src\/a\.js/);
    assert.deepEqual(copies.records()[0].runs, []);
  });
});
