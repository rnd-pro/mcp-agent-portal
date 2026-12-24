import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import './support/direct-git.js';
import { previewRequest, snapshotPreview } from '../../src/node/preview-publication/preview-content.js';
import { verifyStoredCommitApproval } from '../../src/node/workflow-commit-gate.js';
import { pinnedCommitRefusal } from '../../src/node/workflow-commit-submodules.js';
import { workingContentRevision, workingRevision } from '../../src/node/project-graph/technical-context.js';
import {
  commitWorktree,
  provisionWorktree,
  reviewCardCommit,
  reviewedCommitMessage,
} from '../../src/node/workflow-worktree.js';

const ISOLATED_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-sub-config-'));
const EMPTY_GIT_CONFIG = path.join(ISOLATED_CONFIG_DIR, 'gitconfig');
fs.writeFileSync(EMPTY_GIT_CONFIG, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GIT_CONFIG;
process.env.GIT_CONFIG_NOSYSTEM = '1';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const CARD_ID = 'card-sub';
const MESSAGE = { subject: 'feat(lib): update the vendored helper', body: 'Changes the vendored helper.' };
const TITLE = 'Update the vendored helper';
const APPROVED_AUDIT = { status: 'approved', artifactRevision: 'rev-1' };
const PASSING_CHECKS = { artifacts: { ok: true, detail: 'fixture' } };

describe('/commit with a submodule in the card worktree (real git fixtures)', () => {
  let root;
  let repoRoot;
  let card;
  let subDir;

  function git(args, cwd = repoRoot) {
    return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8' }).trim();
  }

  function identify(dir) {
    git(['config', 'user.name', 'Repo Owner'], dir);
    git(['config', 'user.email', 'owner@example.com'], dir);
  }

  function writeFile(dir, rel, contents) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), contents);
  }

  function review(manifest, { reviewChecks = PASSING_CHECKS, audit = APPROVED_AUDIT, revision = 'rev-1' } = {}) {
    return reviewCardCommit({
      worktreePath: card.path, repoRoot, targetBranch: 'main', manifest, message: MESSAGE, title: TITLE, audit, revision, reviewChecks,
    });
  }

  function commit(approval) {
    return commitWorktree({ worktreePath: card.path, repoRoot, baseRef: 'main', approval, cardId: CARD_ID, title: TITLE });
  }

  function heads() {
    return { parent: git(['rev-parse', 'HEAD'], card.path), submodule: git(['rev-parse', 'HEAD'], subDir) };
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-sub-'));
    let libOrigin = path.join(root, 'lib-origin');
    repoRoot = path.join(root, 'repo');
    fs.mkdirSync(libOrigin);
    fs.mkdirSync(repoRoot);
    git(['init', '-q', '-b', 'main'], libOrigin);
    identify(libOrigin);
    writeFile(libOrigin, 'x.js', 'export const x = 1;\n');
    git(['add', '-A'], libOrigin);
    git(['commit', '-qm', 'lib base'], libOrigin);
    git(['init', '-q', '-b', 'main']);
    identify(repoRoot);
    writeFile(repoRoot, '.gitignore', '.agent-portal-worktrees/\n');
    writeFile(repoRoot, 'src/a.js', 'export const a = 1;\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    git(['submodule', 'add', '-q', libOrigin, 'vendor/lib']);
    git(['commit', '-qm', 'add the lib submodule']);
    card = await provisionWorktree({ repoRoot, worktreeRoot: path.join(repoRoot, '.agent-portal-worktrees'), cardId: CARD_ID });
    git(['submodule', 'update', '--init', '-q'], card.path);
    subDir = path.join(card.path, 'vendor/lib');
    identify(card.path);
    identify(subDir);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('gives a preview the audited revision of a card with a submodule change and a moved base', async () => {
    let { baseSha } = card;
    writeFile(card.path, 'preview/index.html', '<p>Card</p>\n');
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    let request = previewRequest({ slug: 'album', title: 'Album', path: 'preview' });
    let previewed = async baseHead => {
      let target = fs.mkdtempSync(path.join(root, 'copy-'));
      return (await snapshotPreview({ worktreePath: card.path, baseSha, baseHead, request, target })).revision;
    };
    let filesOnly = await workingContentRevision(card.path, baseSha);
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let withSubmodule = await workingContentRevision(card.path, baseSha);

    let library = path.join(repoRoot, 'vendor/lib');
    identify(library);
    writeFile(library, 'y.js', 'export const y = 1;\n');
    git(['add', '-A'], library);
    git(['commit', '-qm', 'lib: add y'], library);
    writeFile(repoRoot, 'src/a.js', 'export const a = 3;\n');
    writeFile(repoRoot, 'preview/index.html', '<p>Base</p>\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'change the same files and the pin']);
    let baseHead = git(['rev-parse', 'HEAD']);
    let audited = await workingContentRevision(card.path, baseSha, baseHead);

    assert.equal(new Set([filesOnly, withSubmodule, audited]).size, 3, 'the submodule and the base both count');
    assert.equal(await previewed(baseHead), audited);
    assert.equal(await previewed(null), withSubmodule);
    writeFile(subDir, 'x.js', 'export const x = 3;\n');
    assert.notEqual(await previewed(baseHead), audited);
  });

  it('commits the submodule first and the parent pin names that commit', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    let reviewed = await review(['src/a.js', 'vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.deepEqual(reviewed.approval.submodules.map(sub => [sub.path, sub.paths]), [['vendor/lib', ['x.js']]]);

    let result = await commit(reviewed.approval);
    assert.equal(result.ok, true, result.reason);
    let submoduleSha = git(['rev-parse', 'HEAD'], subDir);
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], subDir), submoduleSha);
    assert.equal(git(['log', '-1', '--format=%s'], subDir), MESSAGE.subject);
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), submoduleSha);
    assert.deepEqual(result.submodules.map(commitEntry => [commitEntry.path, commitEntry.sha]), [['vendor/lib', submoduleSha]]);
    assert.equal(git(['log', '-1', '--format=%s'], card.path), MESSAGE.subject);
  });

  it('refuses a submodule edit made after the review and moves neither repository', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let before = heads();

    writeFile(subDir, 'x.js', 'export const x = 3;\n');
    let result = await commit(reviewed.approval);
    assert.equal(result.ok, false);
    assert.match(result.reason, /changed after the approval/);
    assert.deepEqual(heads(), before);
  });

  it('refuses a commit after the submodule content changed past the audited revision', async () => {
    let baseSha = git(['rev-parse', 'HEAD'], card.path);
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let audited = await workingContentRevision(card.path, baseSha);
    let audit = { status: 'approved', artifactRevision: audited };
    let reviewed = await review(['vendor/lib/x.js'], { audit, revision: audited });
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.equal(await verifyStoredCommitApproval({
      worktreePath: card.path, approval: reviewed.approval, manifest: ['vendor/lib'], audit, revision: audited,
    }), null);

    writeFile(subDir, 'x.js', 'export const x = 4;\n');
    let revised = await workingContentRevision(card.path, baseSha);
    assert.notEqual(revised, audited);
    assert.match(await verifyStoredCommitApproval({
      worktreePath: card.path, approval: reviewed.approval, manifest: ['vendor/lib'], audit, revision: revised,
    }), /artifacts changed after the approval/);
  });

  it('reports a failing review check as not committable with its reason', async () => {
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    let reviewed = await review(['src/a.js'], {
      reviewChecks: { artifacts: { ok: false, detail: 'forbidden artifacts in the manifest: .env' } },
    });
    assert.equal(reviewed.ok, false);
    assert.equal(reviewed.committable, false);
    assert.equal(reviewed.revalidate, true);
    assert.equal(reviewed.approval, undefined);
    assert.match(reviewed.reason, /artifacts check failed: forbidden artifacts in the manifest: \.env/);
  });

  it('refuses a forbidden path inside the submodule', async () => {
    writeFile(subDir, '.pilot-evidence/run.log', 'raw log');
    let reviewed = await review(['vendor/lib/.pilot-evidence/run.log']);
    assert.equal(reviewed.ok, false);
    assert.match(reviewed.reason, /forbidden paths in the commit manifest: vendor\/lib\/\.pilot-evidence\/run\.log/);
  });

  it('leaves a dirty submodule outside a manifest that does not list it', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    let reviewed = await review(['src/a.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.deepEqual(reviewed.leftOutside, ['vendor/lib']);
    assert.equal(reviewed.approval.submodules, undefined);
  });

  it('accepts a submodule commit that already landed for the approval without a second one', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let countBefore = Number(git(['rev-list', '--count', 'HEAD'], subDir));
    git(['add', '--', 'x.js'], subDir);
    git(['commit', '-qm', reviewedCommitMessage(reviewed.approval, CARD_ID)], subDir);
    let landed = git(['rev-parse', 'HEAD'], subDir);

    let result = await commit(reviewed.approval);
    assert.equal(result.ok, true, result.reason);
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), landed);
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], subDir), landed);
    assert.equal(Number(git(['rev-list', '--count', 'HEAD'], subDir)), countBefore + 1);
    assert.equal(result.submodules[0].sha, landed);
  });

  it('refuses a card branch in the submodule that holds an unrelated commit, on every retry', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let unrelated = git(['commit-tree', EMPTY_TREE, '-m', 'unrelated history'], subDir);
    git(['update-ref', `refs/heads/${card.branch}`, unrelated], subDir);
    let before = heads();

    let first = await commit(reviewed.approval);
    let second = await commit(reviewed.approval);
    for (let result of [first, second]) {
      assert.equal(result.ok, false);
      assert.equal(result.revalidate, true);
      assert.match(result.reason, new RegExp(`branch ${card.branch} in submodule vendor/lib holds ${unrelated}`));
    }
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], subDir), unrelated);
    assert.deepEqual(heads(), before);
  });

  it('refuses a submodule commit that a commit hook changed, and moves nothing in the parent', async () => {
    let hooksDir = path.resolve(subDir, git(['rev-parse', '--git-path', 'hooks'], subDir));
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'pre-commit'), [
      '#!/bin/sh',
      'blob=$(printf "hidden\\n" | git hash-object -w --stdin)',
      'git update-index --cacheinfo 100644,$blob,x.js',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let parentBefore = git(['rev-parse', 'HEAD'], card.path);

    let result = await commit(reviewed.approval);
    assert.equal(result.ok, false);
    assert.equal(result.revalidate, true);
    assert.match(result.reason, /does not hold the reviewed content/);
    assert.match(result.reason, /commit hook changed the reviewed content/);
    assert.equal(git(['rev-parse', 'HEAD'], card.path), parentBefore);
  });

  it('verifies a recovered pin: the reviewed commit passes, a commit that only carries the reviewed message does not', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let reviewed = await review(['vendor/lib/x.js']);
    let message = reviewedCommitMessage(reviewed.approval, CARD_ID);
    let sub = reviewed.approval.submodules[0];
    let result = await commit(reviewed.approval);
    assert.equal(result.ok, true, result.reason);
    assert.equal(await pinnedCommitRefusal(card.path, sub, message, card.branch), null);

    git(['checkout', '-q', '--detach', sub.baseSha], subDir);
    writeFile(subDir, 'x.js', 'export const x = 9;\n');
    git(['commit', '-qam', message.trim()], subDir);
    let evil = git(['rev-parse', 'HEAD'], subDir);
    git(['add', '--', 'vendor/lib'], card.path);
    git(['commit', '-qm', message.trim()], card.path);
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), evil);
    assert.match(await pinnedCommitRefusal(card.path, sub, message, card.branch), /does not hold the reviewed content/);
  });

  it('moves the content revision for a non-ASCII file name and for a non-ASCII submodule path', async () => {
    let baseSha = git(['rev-parse', 'HEAD'], card.path);
    writeFile(card.path, 'caf\u00e9.js', 'a\n');
    let fileBefore = await workingContentRevision(card.path, baseSha);
    writeFile(card.path, 'caf\u00e9.js', 'b\n');
    assert.notEqual(await workingContentRevision(card.path, baseSha), fileBefore);

    git(['submodule', 'add', '-q', path.join(root, 'lib-origin'), 'vendor/\u00fc-lib'], card.path);
    let added = await workingContentRevision(card.path, baseSha);
    writeFile(path.join(card.path, 'vendor/\u00fc-lib'), 'x.js', 'export const x = 3;\n');
    assert.notEqual(await workingContentRevision(card.path, baseSha), added);
  });

  it('counts submodule content in the working revision and the content revision', async () => {
    let baseSha = git(['rev-parse', 'HEAD'], card.path);
    let clean = await workingContentRevision(card.path, baseSha);
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let edited = await workingContentRevision(card.path, baseSha);
    assert.notEqual(edited, clean);

    git(['commit', '-qam', 'lib change'], subDir);
    git(['add', '--', 'vendor/lib'], card.path);
    assert.equal(await workingContentRevision(card.path, baseSha), edited);

    let first = await workingRevision(card.path);
    writeFile(subDir, 'x.js', 'export const x = 5;\n');
    let second = await workingRevision(card.path);
    assert.notEqual(second.key, first.key);
  });

  it('refuses a manifest that names a submodule file which has not changed', async () => {
    let unchanged = await review(['vendor/lib/x.js']);
    assert.equal(unchanged.ok, false);
    assert.match(unchanged.reason, /lists unchanged paths: vendor\/lib/);

    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let partly = await review(['vendor/lib/x.js', 'vendor/lib/y.js']);
    assert.equal(partly.ok, false);
    assert.equal(partly.committable, false);
    assert.match(partly.reason, /unchanged paths in submodule vendor\/lib: vendor\/lib\/y\.js/);
  });

  it('refuses a forbidden submodule file that is dirty, and one already committed in the pinned range', async () => {
    writeFile(subDir, '.env', 'SECRET=1\n');
    let dirty = await review(['vendor/lib/.env']);
    assert.equal(dirty.ok, false);
    assert.match(dirty.reason, /forbidden paths in the commit manifest: vendor\/lib\/\.env/);

    git(['add', '-f', '--', '.env'], subDir);
    git(['commit', '-qm', 'leak'], subDir);
    let committed = await review(['vendor/lib']);
    assert.equal(committed.ok, false);
    assert.match(committed.reason, /forbidden paths in the range .*vendor\/lib: \.env/);
  });

  it('provisioning resets a submodule that the card branch does not hold to the pin', async () => {
    let pin = git(['rev-parse', 'HEAD:vendor/lib'], card.path);
    git(['checkout', '-q', '--detach', pin], subDir);
    writeFile(subDir, 'x.js', 'export const x = 7;\n');
    git(['commit', '-qam', 'elsewhere'], subDir);
    let elsewhere = git(['rev-parse', 'HEAD'], subDir);
    assert.notEqual(elsewhere, pin);

    let reused = await provisionWorktree({
      repoRoot, worktreeRoot: path.join(repoRoot, '.agent-portal-worktrees'), cardId: CARD_ID,
    });
    assert.equal(reused.reused, true);
    assert.equal(git(['rev-parse', 'HEAD'], subDir), pin);
  });

  it('reports the pin range of a submodule that is ahead of its pin and also has a named dirty file', async () => {
    let pin = git(['rev-parse', 'HEAD:vendor/lib'], card.path);
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    git(['commit', '-qam', 'ahead of pin'], subDir);
    let ahead = git(['rev-parse', 'HEAD'], subDir);
    writeFile(subDir, 'y.js', 'export const y = 1;\n');

    let reviewed = await review(['vendor/lib/y.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.deepEqual(reviewed.submodules.map(sub => [sub.path, sub.paths]), [['vendor/lib', ['y.js']]]);
    assert.deepEqual(reviewed.pinMoves, [{ path: 'vendor/lib', from: pin, to: ahead, paths: ['x.js'] }]);
  });

  it('refuses a submodule that is ahead of its pin with a forbidden file in the range, though the dirty file is allowed', async () => {
    writeFile(subDir, '.env', 'SECRET=1\n');
    git(['add', '-f', '--', '.env'], subDir);
    git(['commit', '-qm', 'leak into the range'], subDir);
    writeFile(subDir, 'y.js', 'export const y = 1;\n');

    let reviewed = await review(['vendor/lib/y.js']);
    assert.equal(reviewed.ok, false);
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /forbidden paths in the range .*vendor\/lib: \.env/);
    assert.deepEqual(heads().parent, git(['rev-parse', 'HEAD'], card.path));
    assert.equal(git(['diff', '--cached', '--name-only'], subDir), '');
  });

  async function advanceBasePin() {
    let baseSubDir = path.join(repoRoot, 'vendor/lib');
    identify(baseSubDir);
    writeFile(baseSubDir, 'x.js', 'export const x = 5;\n');
    git(['commit', '-qam', 'base lib change'], baseSubDir);
    git(['add', '--', 'vendor/lib'], repoRoot);
    git(['commit', '-qm', 'advance lib pin'], repoRoot);
  }

  async function reprovision() {
    let { provisionWorktree: provision } = await import('../../src/node/workflow-worktree.js');
    let reused = await provision({ repoRoot, worktreeRoot: path.join(repoRoot, '.agent-portal-worktrees'), cardId: CARD_ID });
    assert.equal(reused.reused, true);
    return reused;
  }

  it('keeps the card revision when the base moves a submodule pin that the card clone lacks', async () => {
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    let before = await workingContentRevision(card.path, card.baseSha);
    assert.notEqual(before, null);
    await advanceBasePin();

    card = await reprovision();
    let after = await workingContentRevision(card.path, card.baseSha);
    assert.equal(after, before);
    let reviewed = await review(['src/a.js'], { audit: { status: 'approved', artifactRevision: after }, revision: after });
    assert.equal(reviewed.committable, true, reviewed.reason);
  });

  it('fails closed when a submodule the card changed has a fork pin that cannot be read', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let env = { ...process.env, GIT_INDEX_FILE: path.join(root, 'unreadable-pin.index') };
    execFileSync('git', ['read-tree', '--empty'], { cwd: repoRoot, env });
    execFileSync('git', ['update-index', '--add', '--info-only', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/lib`], { cwd: repoRoot, env });
    let tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env, encoding: 'utf-8' }).trim();
    let unreadable = git(['commit-tree', tree, '-m', 'pin to a missing commit'], repoRoot);
    assert.equal(await workingContentRevision(card.path, unreadable), null);
    let reviewed = await review(['vendor/lib/x.js'], { audit: { status: 'approved', artifactRevision: null }, revision: null });
    assert.equal(reviewed.ok, false);
    assert.match(reviewed.reason, /the card worktree revision cannot be read/);
  });

  it('keeps the card revision when the base moves a pin and the card has a dirty submodule file', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let before = await workingContentRevision(card.path, card.baseSha);
    await advanceBasePin();

    card = await reprovision();
    let after = await workingContentRevision(card.path, card.baseSha);
    assert.equal(after, before);
    let reviewed = await review(['vendor/lib/x.js'], { audit: { status: 'approved', artifactRevision: after }, revision: after });
    assert.equal(reviewed.committable, true, reviewed.reason);

    writeFile(subDir, 'x.js', 'export const x = 3;\n');
    let edited = await workingContentRevision(card.path, card.baseSha);
    assert.notEqual(edited, after);
    assert.match(await verifyStoredCommitApproval({
      worktreePath: card.path, approval: reviewed.approval, manifest: ['vendor/lib'], audit: { status: 'approved', artifactRevision: after }, revision: edited,
    }), /artifacts changed after the approval/);

    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    let committed = await commit(reviewed.approval);
    assert.equal(committed.ok, true, committed.reason);
    let landed = git(['rev-parse', 'HEAD'], subDir);
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), landed);
    assert.equal(git(['log', '-1', '--format=%s'], subDir), MESSAGE.subject);
  });

  function stagePin(sha) {
    git(['update-index', '--cacheinfo', `160000,${sha},vendor/lib`], card.path);
  }

  function removeCheckout() {
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.mkdirSync(subDir);
  }

  function makeLibPins() {
    let libOrigin = path.join(root, 'lib-origin');
    let forkPin = git(['rev-parse', 'HEAD'], libOrigin);
    git(['checkout', '-q', '--detach', forkPin], libOrigin);
    writeFile(libOrigin, 'x.js', 'export const x = 2;\n');
    git(['commit', '-qam', 'pin A changes x'], libOrigin);
    let pinA = git(['rev-parse', 'HEAD'], libOrigin);
    git(['checkout', '-q', '--detach', forkPin], libOrigin);
    writeFile(libOrigin, '.env', 'SECRET=1\n');
    git(['add', '-f', '--', '.env'], libOrigin);
    git(['commit', '-qm', 'pin B adds .env'], libOrigin);
    let pinB = git(['rev-parse', 'HEAD'], libOrigin);
    return { forkPin, pinA, pinB };
  }

  it('changes the revision between two different pins of a submodule without a checkout, and refuses the approval taken on the first', async () => {
    let { forkPin, pinA, pinB } = makeLibPins();
    assert.notEqual(pinA, forkPin);
    assert.notEqual(pinB, forkPin);
    removeCheckout();
    stagePin(pinA);
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    let baseSha = git(['rev-parse', 'HEAD'], card.path);
    let revisionA = await workingContentRevision(card.path, baseSha);
    stagePin(pinB);
    let revisionB = await workingContentRevision(card.path, baseSha);
    assert.notEqual(revisionB, revisionA);
    assert.match(await verifyStoredCommitApproval({
      worktreePath: card.path,
      approval: { paths: ['src/a.js'], artifactRevision: revisionA },
      manifest: ['src/a.js'],
      audit: { status: 'approved', artifactRevision: revisionB },
      revision: revisionB,
    }), /artifacts changed after the approval/);
  });

  it('refuses a staged pin on a submodule without a checkout, names it, and leaves the index as it was', async () => {
    let { pinA } = makeLibPins();
    removeCheckout();
    stagePin(pinA);
    let before = git(['ls-files', '--stage', '--', 'vendor/lib'], card.path);
    let reviewed = await review(['vendor/lib']);
    assert.equal(reviewed.ok, false);
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /vendor\/lib is not checked out/);
    assert.equal(git(['ls-files', '--stage', '--', 'vendor/lib'], card.path), before);
  });

  it('gives a deleted submodule directory a revision apart from an empty one, and commits the deletion', async () => {
    let { pinA } = makeLibPins();
    let baseSha = git(['rev-parse', 'HEAD'], card.path);
    removeCheckout();
    stagePin(pinA);
    let emptyDirectory = await workingContentRevision(card.path, baseSha);
    fs.rmSync(subDir, { recursive: true, force: true });
    let deleted = await workingContentRevision(card.path, baseSha);
    assert.notEqual(deleted, emptyDirectory);
    let reviewed = await review(['vendor/lib'], { audit: { status: 'approved', artifactRevision: deleted }, revision: deleted });
    assert.equal(reviewed.committable, true, reviewed.reason);
    let result = await commit(reviewed.approval);
    assert.equal(result.ok, true, result.reason);
    assert.equal(git(['ls-tree', 'HEAD', '--', 'vendor/lib'], card.path), '');
    assert.equal(await workingContentRevision(card.path, baseSha), deleted);
  });

  it('keeps the revision of an ordinary changed file the same when staged and after the commit, in a repository without submodules', async () => {
    let plainRoot = path.join(root, 'plain');
    fs.mkdirSync(plainRoot);
    git(['init', '-q', '-b', 'main'], plainRoot);
    identify(plainRoot);
    writeFile(plainRoot, '.gitignore', '.agent-portal-worktrees/\n');
    writeFile(plainRoot, 'src/a.js', 'export const a = 1;\n');
    git(['add', '-A'], plainRoot);
    git(['commit', '-qm', 'base'], plainRoot);
    let plain = await provisionWorktree({
      repoRoot: plainRoot, worktreeRoot: path.join(plainRoot, '.agent-portal-worktrees'), cardId: 'card-plain',
    });
    identify(plain.path);
    let baseSha = git(['rev-parse', 'HEAD'], plain.path);
    writeFile(plain.path, 'src/a.js', 'export const a = 2;\n');
    let before = await workingContentRevision(plain.path, baseSha);
    git(['add', '--', 'src/a.js'], plain.path);
    assert.equal(await workingContentRevision(plain.path, baseSha), before);
    let reviewed = await reviewCardCommit({
      worktreePath: plain.path,
      repoRoot: plainRoot,
      targetBranch: 'main',
      manifest: ['src/a.js'],
      message: MESSAGE,
      title: TITLE,
      audit: { status: 'approved', artifactRevision: before },
      revision: before,
      reviewChecks: PASSING_CHECKS,
    });
    assert.equal(reviewed.committable, true, reviewed.reason);
    let result = await commitWorktree({
      worktreePath: plain.path, repoRoot: plainRoot, baseRef: 'main', approval: reviewed.approval, cardId: 'card-plain', title: TITLE,
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(await workingContentRevision(plain.path, baseSha), before);
  });
  it('refuses a committed .env in a submodule whose pin is staged, as it does unstaged', async () => {
    writeFile(subDir, '.env', 'SECRET=1\n');
    git(['add', '-f', '--', '.env'], subDir);
    git(['commit', '-qm', 'leak'], subDir);
    git(['add', '--', 'vendor/lib'], card.path);
    let parentBefore = git(['rev-parse', 'HEAD'], card.path);
    let reviewed = await review(['vendor/lib']);
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /forbidden paths in the range .*vendor\/lib: \.env/);
    let result = await commit(reviewed.approval ?? null);
    assert.equal(result.ok, false);
    assert.equal(git(['rev-parse', 'HEAD'], card.path), parentBefore);
  });

  it('keeps the file-only revision of a card whose submodules did not change', async () => {
    let sha256 = value => createHash('sha256').update(value).digest('hex');
    let baseSha = git(['rev-parse', 'HEAD'], card.path);
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    writeFile(card.path, 'src/b.js', 'export const b = 1;\n');
    let digests = [
      `src/a.js:${sha256('export const a = 2;\n')}`,
      `src/b.js:${sha256('export const b = 1;\n')}`,
    ];
    let fileOnly = sha256(digests.join('\0')).slice(0, 12);
    assert.equal(await workingContentRevision(card.path, baseSha), fileOnly);

    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    assert.notEqual(await workingContentRevision(card.path, baseSha), fileOnly);
    git(['checkout', '-q', '--', 'x.js'], subDir);
    assert.equal(await workingContentRevision(card.path, baseSha), fileOnly);
  });

  it('refuses a pin move whose commits add a key and delete it again', async () => {
    writeFile(subDir, 'deploy.key', 'fixture\n');
    git(['add', '-f', '--', 'deploy.key'], subDir);
    git(['commit', '-qm', 'add a key'], subDir);
    git(['rm', '-q', '--', 'deploy.key'], subDir);
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    git(['commit', '-qam', 'remove the key'], subDir);
    let clean = await review(['vendor/lib']);
    assert.equal(clean.committable, false);
    assert.match(clean.reason, /forbidden paths in the commits of the range .*vendor\/lib: deploy\.key/);

    writeFile(subDir, 'x.js', 'export const x = 3;\n');
    let dirty = await review(['vendor/lib/x.js']);
    assert.equal(dirty.committable, false);
    assert.match(dirty.reason, /forbidden paths in the commits of the range .*vendor\/lib: deploy\.key/);
  });

  it('refuses a key that only a merge commit of the range holds', async () => {
    git(['checkout', '-q', '-b', 'side'], subDir);
    writeFile(subDir, 'y.js', 'export const y = 1;\n');
    git(['add', '--', 'y.js'], subDir);
    git(['commit', '-qm', 'side'], subDir);
    git(['checkout', '-q', '--detach', 'HEAD~1'], subDir);
    git(['merge', '-q', '--no-ff', '--no-commit', 'side'], subDir);
    writeFile(subDir, 'deploy.key', 'fixture\n');
    git(['add', '-f', '--', 'deploy.key'], subDir);
    git(['commit', '-qm', 'merge side'], subDir);
    git(['rm', '-q', '--', 'deploy.key'], subDir);
    git(['commit', '-qm', 'remove the key'], subDir);
    let reviewed = await review(['vendor/lib']);
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /: deploy\.key/);
  });

  it('accepts a pin move that merges a range without forbidden files into a history that already had one', async () => {
    let start = git(['rev-parse', 'HEAD'], subDir);
    writeFile(subDir, 'old.log', 'fixture\n');
    git(['add', '-f', '--', 'old.log'], subDir);
    git(['commit', '-qm', 'published before'], subDir);
    let pin = git(['rev-parse', 'HEAD'], subDir);
    git(['add', '--', 'vendor/lib'], card.path);
    git(['commit', '-qm', 'pin the published commit'], card.path);
    git(['checkout', '-q', '--detach', start], subDir);
    writeFile(subDir, 'y.js', 'export const y = 1;\n');
    git(['add', '--', 'y.js'], subDir);
    git(['commit', '-qm', 'side'], subDir);
    git(['merge', '-q', '--no-ff', '-m', 'merge the published commit', pin], subDir);
    let reviewed = await review(['vendor/lib']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.deepEqual(reviewed.pinMoves[0].paths, ['y.js']);
  });

  it('refuses a committed .env in a submodule with a staged pin and a named dirty file', async () => {
    writeFile(subDir, '.env', 'SECRET=1\n');
    git(['add', '-f', '--', '.env'], subDir);
    git(['commit', '-qm', 'leak'], subDir);
    writeFile(subDir, 'y.js', 'export const y = 1;\n');
    git(['add', '--', 'vendor/lib'], card.path);
    let reviewed = await review(['vendor/lib/y.js']);
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /forbidden paths in the range .*vendor\/lib: \.env/);
  });

  it('reports the same pin move whether the pin is staged or not', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    git(['commit', '-qam', 'ahead of pin'], subDir);
    writeFile(subDir, 'y.js', 'export const y = 1;\n');
    let pin = git(['rev-parse', 'HEAD:vendor/lib'], card.path);
    let unstaged = await review(['vendor/lib/y.js']);
    assert.equal(unstaged.committable, true, unstaged.reason);
    git(['add', '--', 'vendor/lib'], card.path);
    let staged = await review(['vendor/lib/y.js']);
    assert.equal(staged.committable, true, staged.reason);
    assert.deepEqual(staged.pinMoves, unstaged.pinMoves);
    assert.equal(staged.pinMoves[0].from, pin);
    assert.deepEqual(staged.pinMoves[0].paths, ['x.js']);
  });

  it('reviews a newly added submodule from its whole content, and refuses a forbidden file in it', async () => {
    let newOrigin = path.join(root, 'new-origin');
    fs.mkdirSync(newOrigin);
    git(['init', '-q', '-b', 'main'], newOrigin);
    identify(newOrigin);
    writeFile(newOrigin, 'x.js', 'export const x = 1;\n');
    git(['add', '-A'], newOrigin);
    git(['commit', '-qm', 'new lib base'], newOrigin);
    git(['submodule', 'add', '-q', newOrigin, 'vendor/new'], card.path);
    let newDir = path.join(card.path, 'vendor/new');
    identify(newDir);
    let clean = await review(['.gitmodules', 'vendor/new']);
    assert.equal(clean.committable, true, clean.reason);
    assert.deepEqual(clean.pinMoves, [{
      path: 'vendor/new', from: null, to: git(['rev-parse', 'HEAD'], newDir), paths: ['x.js'],
    }]);

    writeFile(newDir, '.env', 'SECRET=1\n');
    git(['add', '-f', '--', '.env'], newDir);
    git(['commit', '-qm', 'leak'], newDir);
    git(['add', '--', 'vendor/new'], card.path);
    let leaking = await review(['.gitmodules', 'vendor/new']);
    assert.equal(leaking.committable, false);
    assert.match(leaking.reason, /forbidden paths in the content of new submodule vendor\/new at [0-9a-f]+: \.env/);
  });

  it('refuses a nested repository that the parent does not record as a submodule, and names it', async () => {
    let nested = path.join(card.path, 'vendor/nest');
    writeFile(nested, 'x.js', 'export const x = 1;\n');
    git(['init', '-q', '-b', 'main'], nested);
    identify(nested);
    git(['add', '-A'], nested);
    git(['commit', '-qm', 'nest base'], nested);
    let reviewed = await review(['vendor/nest']);
    assert.equal(reviewed.ok, false);
    assert.equal(reviewed.committable, false);
    assert.equal(reviewed.revalidate, true);
    assert.match(reviewed.reason, /vendor\/nest is a git repository the parent does not record as a submodule/);
    assert.equal(git(['diff', '--cached', '--name-only'], card.path), '');
  });

  it('refuses a tracked symlink replaced on disk by a repository, names it, and leaves the index as it was', async () => {
    fs.symlinkSync('a.js', path.join(card.path, 'src/link.js'));
    git(['add', '--', 'src/link.js'], card.path);
    git(['commit', '-qm', 'add a link'], card.path);
    let replaced = path.join(card.path, 'src/link.js');
    fs.rmSync(replaced);
    fs.mkdirSync(replaced);
    git(['init', '-q', '-b', 'main'], replaced);
    identify(replaced);
    writeFile(replaced, '.env', 'SECRET=1\n');
    git(['add', '-f', '--', '.env'], replaced);
    git(['commit', '-qm', 'leak'], replaced);
    let before = git(['ls-files', '--stage', '--', 'src/link.js'], card.path);

    let reviewed = await review(['src/link.js']);
    assert.equal(reviewed.ok, false);
    assert.equal(reviewed.committable, false);
    assert.equal(reviewed.revalidate, true);
    assert.match(reviewed.reason, /src\/link\.js is a git repository the parent does not record as a submodule/);
    assert.equal(git(['diff', '--cached', '--name-only'], card.path), '');
    assert.equal(git(['ls-files', '--stage', '--', 'src/link.js'], card.path), before);
  });

  it('provisions a valid submodule although .gitmodules holds a stale entry for a path that is not a gitlink', async () => {
    let libOrigin = path.join(root, 'lib-origin');
    git(['config', '-f', '.gitmodules', 'submodule.gone.path', 'vendor/gone'], repoRoot);
    git(['config', '-f', '.gitmodules', 'submodule.gone.url', libOrigin], repoRoot);
    git(['add', '--', '.gitmodules'], repoRoot);
    git(['commit', '-qm', 'stale submodule entry'], repoRoot);
    let fresh = await provisionWorktree({
      repoRoot, worktreeRoot: path.join(repoRoot, '.agent-portal-worktrees'), cardId: 'card-stale',
    });
    let freshSub = path.join(fresh.path, 'vendor/lib');
    assert.equal(fs.existsSync(path.join(freshSub, '.git')), true);
    assert.equal(fs.readFileSync(path.join(freshSub, 'x.js'), 'utf-8'), 'export const x = 1;\n');
  });

  function indexState() {
    return `${git(['ls-files', '--stage'], card.path)}\n${git(['diff', '--cached', '--name-only'], card.path)}`;
  }

  function newSubmoduleOrigin(name) {
    let origin = path.join(root, `${name}-origin`);
    fs.mkdirSync(origin);
    git(['init', '-q', '-b', 'main'], origin);
    identify(origin);
    writeFile(origin, 'y.js', 'export const y = 1;\n');
    git(['add', '-A'], origin);
    git(['commit', '-qm', `${name} base`], origin);
    return origin;
  }

  it('reviews a new submodule twice leaving the index as it was, then commits it with no staging in between', async () => {
    git(['submodule', 'add', '-q', newSubmoduleOrigin('two'), 'vendor/two'], card.path);
    let twoDir = path.join(card.path, 'vendor/two');
    identify(twoDir);
    let staged = indexState();

    let first = await review(['.gitmodules', 'vendor/two']);
    assert.equal(first.committable, true, first.reason);
    assert.equal(indexState(), staged);
    let second = await review(['.gitmodules', 'vendor/two']);
    assert.equal(second.committable, true, second.reason);
    assert.equal(indexState(), staged);

    let committed = await commit(second.approval);
    assert.equal(committed.ok, true, committed.reason);
    assert.equal(git(['rev-parse', 'HEAD:vendor/two'], card.path), git(['rev-parse', 'HEAD'], twoDir));
    assert.deepEqual(git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], card.path).split('\n').sort(), ['.gitmodules', 'vendor/two']);
  });

  it('commits a dirty new submodule first and the parent pin names that commit', async () => {
    git(['submodule', 'add', '-q', newSubmoduleOrigin('three'), 'vendor/three'], card.path);
    let threeDir = path.join(card.path, 'vendor/three');
    identify(threeDir);
    writeFile(threeDir, 'y.js', 'export const y = 2;\n');

    let reviewed = await review(['.gitmodules', 'vendor/three/y.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.deepEqual(reviewed.approval.submodules.map(sub => [sub.path, sub.paths]), [['vendor/three', ['y.js']]]);
    let committed = await commit(reviewed.approval);
    assert.equal(committed.ok, true, committed.reason);
    let sha = git(['rev-parse', 'HEAD'], threeDir);
    assert.equal(git(['rev-parse', 'HEAD:vendor/three'], card.path), sha);
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], threeDir), sha);
  });

  it('commits staged removals of an ordinary file and of a submodule', async () => {
    git(['rm', '-q', 'src/a.js'], card.path);
    git(['rm', '-q', 'vendor/lib'], card.path);
    let staged = indexState();

    let reviewed = await review(['.gitmodules', 'src/a.js', 'vendor/lib']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.equal(indexState(), staged);
    let committed = await commit(reviewed.approval);
    assert.equal(committed.ok, true, committed.reason);
    let tree = git(['ls-tree', '-r', '--name-only', 'HEAD'], card.path).split('\n');
    assert.equal(tree.includes('src/a.js'), false);
    assert.equal(tree.includes('vendor/lib'), false);
  });

  it('leaves a pre-staged index as it was when the review refuses and when the commit drifts', async () => {
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    git(['add', '--', 'src/a.js'], card.path);
    let staged = indexState();

    let refused = await review(['src/a.js'], { reviewChecks: { artifacts: { ok: false, detail: 'fixture' } } });
    assert.equal(refused.committable, false);
    assert.equal(indexState(), staged);

    let reviewed = await review(['src/a.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let movedBase = git(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'move base'], card.path);
    git(['update-ref', 'HEAD', movedBase], card.path);
    let drifted = await commit(reviewed.approval);
    assert.equal(drifted.ok, false);
    assert.equal(indexState(), staged);
  });

  it('refuses a commit whose staged content differs from the reviewed content, and leaves the index as it was', async () => {
    let filter = path.join(root, 'reviewed-filter.sh');
    fs.writeFileSync(filter, '#!/bin/sh\nif [ -n "$GIT_INDEX_FILE" ]; then cat; else echo "changed after the review"; fi\n', { mode: 0o755 });
    git(['config', 'filter.reviewed.clean', filter], repoRoot);
    fs.mkdirSync(path.join(repoRoot, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.git', 'info', 'attributes'), 'src/a.js filter=reviewed\n');
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    let reviewed = await review(['src/a.js']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let staged = indexState();
    let head = git(['rev-parse', 'HEAD'], card.path);

    let committed = await commit(reviewed.approval);
    assert.equal(committed.ok, false);
    assert.equal(committed.revalidate, true);
    assert.equal(git(['rev-parse', 'HEAD'], card.path), head);
    assert.equal(indexState(), staged);
  });

  it('commits a tracked directory removed with git rm and a file of the same name in its place', async () => {
    writeFile(card.path, 'dir/a.txt', 'kept\n');
    git(['add', '--', 'dir/a.txt'], card.path);
    git(['commit', '-qm', 'add dir'], card.path);
    git(['rm', '-q', 'dir/a.txt'], card.path);
    writeFile(card.path, 'dir', 'now a file\n');

    let reviewed = await review(['dir/a.txt', 'dir']);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let committed = await commit(reviewed.approval);
    assert.equal(committed.ok, true, committed.reason);
    assert.equal(git(['cat-file', '-t', 'HEAD:dir'], card.path), 'blob');
    assert.equal(git(['ls-tree', '--name-only', 'HEAD', 'dir/'], card.path), '');
  });
});

after(() => {
  fs.rmSync(ISOLATED_CONFIG_DIR, { recursive: true, force: true });
});
