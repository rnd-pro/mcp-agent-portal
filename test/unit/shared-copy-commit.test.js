import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { git, read, sharedFixture, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';

const CHECKS = { artifacts: { ok: true, detail: 'fixture' } };

let place;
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

afterEach(() => fixture.close());

function installHook(name, body) {
  let hooks = path.join(place.root, 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  git(['config', 'core.hooksPath', hooks], place.repo);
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
});
