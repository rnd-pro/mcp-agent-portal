import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { copiesReport } from '../../src/node/shared-copy/copies-report.js';
import { sharedCopyHint } from '../../src/node/shared-copy/shared-prompt.js';
import { git, read, sharedFixture, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';

const LATER_MS = 10 * 60_000;

let place;
let fixture;
let remote;
let other;

function commitAt(dir, files, message = 'feat: change files') {
  writeFiles(dir, files);
  git(['add', '--', ...Object.keys(files)], dir);
  git(['commit', '-qm', message], dir);
  return git(['rev-parse', 'HEAD'], dir);
}

// Another clone publishes, as a preview publication does.
function publish(files) {
  let sha = commitAt(other, files);
  git(['push', '-q', 'origin', 'main'], other);
  return sha;
}

async function report() {
  return copiesReport(fixture.copies.records()[0], { runsIn: () => [], now: Date.now() });
}

async function hint(card) {
  return sharedCopyHint(await fixture.copies.brief(card));
}

function headOf(dir) {
  return git(['rev-parse', 'HEAD'], dir);
}

beforeEach(() => {
  place = temporaryRepo();
  fixture = sharedFixture(place);
  remote = path.join(place.root, 'remote.git');
  other = path.join(place.root, 'other');
  git(['clone', '-q', '--bare', place.repo, remote], place.root);
  git(['remote', 'add', 'origin', remote], place.repo);
  git(['fetch', '-q', 'origin'], place.repo);
  git(['branch', '-q', '--set-upstream-to=origin/main', 'main'], place.repo);
  git(['clone', '-q', remote, other], place.root);
  for (let [name, value] of [['user.name', 'Repo Owner'], ['user.email', 'owner@example.com']]) git(['config', name, value], other);
});

afterEach(() => fixture.close());

describe('base of a shared copy with a remote', () => {
  it('starts from the remote branch when the local one lags, and leaves the main checkout alone', async () => {
    let local = headOf(place.repo);
    let first = publish({ 'src/b.js': 'published\n' });
    let a = await fixture.card('a');
    let dir = a.metadata.worktree.path;
    assert.deepEqual([headOf(dir), a.metadata.worktree.baseRef], [first, 'main']);
    assert.doesNotMatch(await hint(a), /commits behind|Base of the copy/);

    let second = publish({ 'src/c.js': 'published\n' });
    await fixture.card('b');
    assert.equal(headOf(dir), first, 'no second fetch moments later');
    fixture.advance(LATER_MS);
    await fixture.card('c');
    assert.equal(headOf(dir), second);
    assert.deepEqual([headOf(place.repo), git(['rev-parse', 'main'], place.repo), git(['status', '--porcelain'], place.repo)], [local, local, '']);
    assert.equal(fs.existsSync(path.join(place.repo, '.git/FETCH_HEAD')) && read(place.repo, '.git/FETCH_HEAD').includes(second), false);
    let { shared, integration } = await report();
    assert.deepEqual([shared.ahead, shared.behind, shared.upstream, integration.fastForward], [0, 0, 'origin/main', false]);
  });

  it('merges the remote branch beside commits of cards, and reports only their work as waiting', async () => {
    let dir = (await fixture.card('a')).metadata.worktree.path;
    let own = commitAt(dir, { 'src/a.js': 'of the card\n' }, 'fix: change a');
    let published = publish({ 'src/b.js': 'published\n' });
    git(['fetch', '-q', 'origin'], place.repo);
    let before = await report();
    assert.deepEqual([before.shared.behind, before.integration.fastForward], [1, false], 'a push of this integration would be refused');
    fixture.advance(LATER_MS);
    let b = await fixture.card('b');
    assert.deepEqual(git(['show', '-s', '--format=%P', 'HEAD'], dir).split(' '), [own, published]);
    assert.equal(git(['status', '--porcelain'], dir), '');
    let { shared, integration, warnings } = await report();
    assert.deepEqual([shared.waiting, shared.behind, integration.fastForward, warnings], [1, 0, true, []]);
    assert.doesNotMatch(await hint(b), /commits behind/);

    let head = headOf(dir);
    publish({ 'src/a.js': 'of the base\n' });
    fixture.advance(LATER_MS);
    let c = await fixture.card('c');
    assert.equal(headOf(dir), head);
    assert.match(await hint(c), /1 commits behind origin\/main, because its own commits conflict in src\/a\.js.*git show origin\/main:<file>/s);
  });

  it('follows the local branch when the two have diverged, and says so', async () => {
    let dir = (await fixture.card('a')).metadata.worktree.path;
    publish({ 'src/b.js': 'published\n' });
    let local = commitAt(place.repo, { 'src/c.js': 'local\n' });
    fixture.advance(LATER_MS);
    let b = await fixture.card('b');
    assert.equal(headOf(dir), local);
    assert.match(await hint(b), /main and origin\/main have diverged \(1 and 1 commits/);
    let { shared, integration, warnings } = await report();
    assert.deepEqual([shared.behind, integration.fastForward], [1, false]);
    assert.match(warnings.join('\n'), /have diverged/);
  });

  it('goes on with the newest known commit when the remote cannot be reached, and says so', async () => {
    let known = publish({ 'src/b.js': 'published\n' });
    git(['fetch', '-q', 'origin'], place.repo);
    publish({ 'src/c.js': 'published\n' });
    fs.renameSync(remote, `${remote}-away`);
    let a = await fixture.card('a');
    assert.equal(headOf(a.metadata.worktree.path), known);
    assert.match(await hint(a), /origin\/main could not be fetched in time, so the newest known commit may be old/);
    assert.match((await report()).warnings.join('\n'), /could not be fetched/);

    git(['branch', '-q', '--unset-upstream', 'main'], place.repo);
    assert.match(await hint(await fixture.card('b')), /main has no upstream branch/);
  });

  it('refuses submodules that only the remote branch brings', async () => {
    git(['update-index', '--add', '--cacheinfo', `160000,${headOf(other)},module`], other);
    git(['commit', '-qm', 'feat: add a module'], other);
    git(['push', '-q', 'origin', 'main'], other);
    await assert.rejects(fixture.card('a'), /submodules/);
  });
});
