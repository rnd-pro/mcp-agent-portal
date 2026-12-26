import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cardMergeMessage, commitMessageRefusal, verifyStoredCommitApproval } from '../../src/node/workflow-commit-gate.js';
import { artifactsCheck } from '../../src/node/workflow-commit-review.js';
import { isPrivateEvidencePath } from '../../src/node/workflow-commit-policy.js';
import {
  commitWorktree,
  mergeWorktree,
  cardOutputsFolder,
  preserveCardEvidence,
  provisionWorktree,
  reviewCardCommit,
  reviewedCommitMessage,
} from '../../src/node/workflow-worktree.js';

const REVIEW_CHECKS = {
  artifacts: { ok: true, detail: 'fixture' },
};

const APPROVED_AUDIT = { status: 'approved', artifactRevision: 'rev-1' };
const MESSAGE = { subject: 'feat(gate): commit only the reviewed manifest', body: 'Stages the listed paths only.' };

it('uses neutral commit messages for provider-bearing card metadata', () => {
  let cardId = 'tracker-local-codex-cloud-agents-004';
  let alias = `card-${createHash('sha256').update(cardId).digest('hex').slice(0, 20)}`;
  assert.match(commitMessageRefusal({ subject: 'fix: remove CoDeX label' }), /neutral/);
  assert.match(commitMessageRefusal({ subject: 'fix: update labels', body: 'Remove CODEX label' }), /neutral/);
  assert.equal(reviewedCommitMessage({ message: MESSAGE }, cardId), `${MESSAGE.subject}\n\n${MESSAGE.body}\n\nCard: ${alias}\n`);
  let merge = cardMergeMessage({ title: 'Fix Codex labels', cardId, branch: `agent-portal/${cardId}`, baseRef: 'codex/legacy' });
  assert.doesNotMatch(merge, /codex/i);
  assert.match(merge, new RegExp(`Card: ${alias}`));
  assert.match(merge, new RegExp(`agent-portal/${alias}`));
  assert.equal(cardMergeMessage({ title: 'Fix labels', cardId: alias, branch: `agent-portal/${alias}`, baseRef: 'main' }).includes(`Card: ${alias}`), true);
});

describe('/commit gate for card worktrees (real git fixtures)', () => {
  let repoRoot;
  let worktreeRoot;
  let card;

  function git(args, cwd = repoRoot) {
    return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
  }

  function writeFile(rel, contents, cwd = card.path) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), contents);
  }

  async function review(reviewChecks = REVIEW_CHECKS, { manifest = ['src/a.js'], audit = APPROVED_AUDIT, revision = 'rev-1', message = MESSAGE } = {}) {
    return reviewCardCommit({
      worktreePath: card.path, repoRoot, targetBranch: 'main', manifest, message, title: 'Add the gate', audit, revision, reviewChecks,
    });
  }

  async function commit(approval, title = 'Add the gate') {
    return commitWorktree({ worktreePath: card.path, repoRoot, baseRef: 'main', approval, cardId: 'card-gate', title });
  }

  beforeEach(async () => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-repo-'));
    worktreeRoot = path.join(repoRoot, '.agent-portal-worktrees');
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.name', 'Repo Owner']);
    git(['config', 'user.email', 'owner@example.com']);
    writeFile('src/a.js', 'export const a = 1;\n', repoRoot);
    writeFile('.gitignore', 'node_modules/\n.agent-portal-worktrees/\n', repoRoot);
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    card = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-gate' });
    git(['config', 'user.name', 'Repo Owner'], card.path);
    git(['config', 'user.email', 'owner@example.com'], card.path);
  });

  afterEach(() => {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  });

  it('commits only the reviewed manifest and leaves private evidence outside Git', async () => {
    writeFile('src/a.js', 'export const a = 2;\n');
    writeFile('.pilot-evidence/screens/run-1.png', 'png');
    writeFile('.pilot-evidence/test-run.log', 'raw log');
    writeFile('.pilot-evidence/host-inventory.txt', 'raw host');

    let reviewed = await review();
    assert.equal(reviewed.committable, true);
    assert.deepEqual(reviewed.paths, ['src/a.js']);
    assert.deepEqual(
      [...reviewed.leftOutside].sort(),
      ['.pilot-evidence/host-inventory.txt', '.pilot-evidence/screens/run-1.png', '.pilot-evidence/test-run.log'],
    );

    let res = await commit(reviewed.approval);
    assert.equal(res.ok, true);
    assert.equal(res.committed, true);
    assert.deepEqual(res.paths, ['src/a.js']);
    assert.deepEqual(git(['show', '--name-only', '--format=', res.sha]).split('\n'), ['src/a.js']);
    assert.equal(git(['ls-tree', '-r', '--name-only', 'HEAD']).includes('.pilot-evidence'), false);
    assert.equal(fs.readFileSync(path.join(card.path, '.pilot-evidence/test-run.log'), 'utf-8'), 'raw log');
    assert.equal(git(['diff', '--cached', '--name-only'], card.path), '', 'nothing is left staged');
  });

  it('refuses a commit and a merge when the base checkout is not on the card target', async () => {
    writeFile('src/a.js', 'export const a = 3;\n');
    let reviewed = await review();
    git(['checkout', '-q', '-b', 'other']);
    let baseBefore = git(['rev-parse', 'HEAD']);

    let res = await commit(reviewed.approval);
    assert.equal(res.ok, false);
    assert.match(res.reason, /target branch mismatch/);
    assert.equal(git(['rev-parse', card.branch]), git(['rev-parse', 'main']), 'the card branch has no commit');

    git(['checkout', '-q', 'main']);
    let committed = await commit(reviewed.approval);
    assert.equal(committed.ok, true);
    git(['checkout', '-q', 'other']);
    let merge = await mergeWorktree({ repoRoot, branch: card.branch, baseRef: 'main', message: 'merge' });
    assert.equal(merge.ok, false);
    assert.match(merge.detail, /target branch mismatch/);
    assert.equal(git(['rev-parse', 'HEAD']), baseBefore, 'the base is not merged into');
  });

  it('commits and merges a card cut from a detached base checkout, only while it stays on that commit', async () => {
    git(['checkout', '-q', '--detach']);
    let base = git(['rev-parse', 'HEAD']);
    card = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-detached' });
    assert.equal(card.baseRef, base);
    writeFile('src/a.js', 'export const a = 3;\n');
    let input = {
      worktreePath: card.path, repoRoot, manifest: ['src/a.js'], message: MESSAGE, title: 'Add the gate',
      audit: APPROVED_AUDIT, revision: 'rev-1', reviewChecks: REVIEW_CHECKS,
    };
    let reviewed = await reviewCardCommit({ ...input, targetBranch: base });
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed.checks));
    let ship = () => commitWorktree({ worktreePath: card.path, repoRoot, baseRef: base, approval: reviewed.approval, cardId: 'card-detached', title: 'Add the gate' });

    git(['commit', '-q', '--allow-empty', '-m', 'moved']);
    assert.match((await ship()).reason, /target branch mismatch/, 'another commit');
    git(['checkout', '-q', 'main']);
    assert.equal(git(['rev-parse', 'HEAD']), base);
    assert.match((await ship()).reason, /target branch mismatch/, 'a branch, though on the same commit');
    git(['checkout', '-q', '--detach']);
    let short = await reviewCardCommit({ ...input, targetBranch: base.slice(0, 12) });
    assert.match(short.reason, /target branch mismatch/, 'a short commit name');

    let committed = await ship();
    assert.equal(committed.committed, true, committed.reason);
    let merged = await mergeWorktree({ repoRoot, branch: card.branch, baseRef: base, message: 'merge' });
    assert.equal(merged.merged, true, merged.detail);
    assert.equal(git(['show', 'HEAD:src/a.js']), 'export const a = 3;');
  });

  it('refuses a stale approval after the diff changed, then commits after revalidation', async () => {
    writeFile('src/a.js', 'export const a = 4;\n');
    let reviewed = await review();
    writeFile('src/a.js', 'export const a = 5;\n');
    let headBefore = git(['rev-parse', card.branch]);

    let stale = await commit(reviewed.approval);
    assert.equal(stale.ok, false);
    assert.equal(stale.revalidate, true);
    assert.match(stale.reason, /staged content changed/);
    assert.equal(git(['rev-parse', card.branch]), headBefore, 'no commit is made on drift');
    assert.equal(git(['diff', '--cached', '--name-only'], card.path), '', 'the refused manifest is unstaged');

    let fresh = await review();
    let committed = await commit(fresh.approval);
    assert.equal(committed.ok, true);
    assert.equal(git(['show', `${card.branch}:src/a.js`]), 'export const a = 5;');
  });

  it('does not duplicate the commit when a crash leaves the card committed but unmerged', async () => {
    writeFile('src/a.js', 'export const a = 6;\n');
    let reviewed = await review();
    let first = await commit(reviewed.approval);
    assert.equal(first.committed, true);
    let commitCount = git(['rev-list', '--count', card.branch]);

    let retry = await commit(reviewed.approval);
    assert.equal(retry.ok, true);
    assert.equal(retry.committed, false);
    assert.equal(retry.reason, 'nothing to commit');
    assert.equal(git(['rev-list', '--count', card.branch]), commitCount, 'the retry adds no commit');

    let merged = await mergeWorktree({ repoRoot, branch: card.branch, baseRef: 'main', message: 'merge', approvedCommit: first.sha });
    assert.equal(merged.merged, true);
    let remerged = await mergeWorktree({ repoRoot, branch: card.branch, baseRef: 'main', message: 'merge', approvedCommit: first.sha });
    assert.equal(remerged.alreadyMerged, true);
  });

  it('refuses an approval reviewed for another base than the card was cut from', async () => {
    writeFile('src/a.js', 'export const a = 8;\n');
    let reviewed = await review();
    let res = await commitWorktree({
      worktreePath: card.path, repoRoot, baseRef: 'release', approval: reviewed.approval, cardId: 'card-gate', title: 'x',
    });
    assert.equal(res.ok, false);
    assert.match(res.reason, /the approval targets main but the card was cut from release/);
    assert.equal(git(['rev-parse', card.branch]), git(['rev-parse', 'main']), 'no commit is made');
  });

  it('keeps private evidence in the card evidence area outside Git before the worktree is removed', async () => {
    writeFile('src/a.js', 'export const a = 9;\n');
    writeFile('.pilot-evidence/test-run.log', 'raw log');
    let reviewed = await review();
    let res = await commit(reviewed.approval);
    let kept = await preserveCardEvidence({
      dir: cardOutputsFolder(repoRoot, 'card-gate').dir, worktreePath: card.path, paths: res.leftOutside,
    });
    assert.equal(kept.ok, true);
    assert.equal(fs.readFileSync(path.join(kept.dir, '.pilot-evidence/test-run.log'), 'utf-8'), 'raw log');
    assert.equal(git(['ls-tree', '-r', '--name-only', 'HEAD']).includes('test-run.log'), false);
  });

  it('refuses unexpected staged files and a commit without the required checks', async () => {
    writeFile('src/a.js', 'export const a = 7;\n');
    writeFile('.pilot-evidence/stray.log', 'staged by a worker');
    git(['add', '--', '.pilot-evidence/stray.log'], card.path);
    let unexpected = await review();
    assert.equal(unexpected.ok, false);
    assert.match(unexpected.reason, /unexpected staged files: .pilot-evidence\/stray.log/);
    git(['reset', '-q', '--', '.pilot-evidence/stray.log'], card.path);

    let reviewed = await review({ other: { ok: true } });
    let missing = await commit(reviewed.approval);
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /required \/commit checks missing: artifacts/);
    assert.equal(git(['rev-parse', card.branch]), git(['rev-parse', 'main']));
  });

  it('refuses a commit subject that only counts files or copies the card title', async () => {
    let title = 'feat(gate): commit only the reviewed manifest';
    assert.match(commitMessageRefusal({ subject: 'chore(node): update 2 files' }, title), /only counts files/);
    assert.match(commitMessageRefusal({ subject: title }, title), /copies the card title/);
    assert.match(commitMessageRefusal({ subject: `feat(gate): ${'x'.repeat(70)}` }, title), /longer than 72/);
    assert.match(commitMessageRefusal({ subject: 'Add the gate' }, title), /not Conventional Commits/);
    assert.match(commitMessageRefusal(null, title), /no reviewed commit message/);
    assert.equal(commitMessageRefusal({ subject: 'feat(node): commit only the reviewed manifest' }, title), null);

    writeFile('src/a.js', 'export const a = 20;\n');
    let generic = await review(REVIEW_CHECKS, { message: { subject: 'chore(src): update 1 file' } });
    assert.equal(generic.ok, false);
    assert.match(generic.reason, /only counts files/);
    assert.equal(git(['diff', '--cached', '--name-only'], card.path), '', 'nothing is staged for a refused message');
  });

  it('commits the reviewed subject and body with the card trailer, never a file count', async () => {
    writeFile('src/a.js', 'export const a = 21;\n');
    let reviewed = await review();
    let res = await commit(reviewed.approval);
    assert.equal(res.committed, true);
    assert.equal(
      git(['log', '-1', '--format=%B', card.branch]),
      reviewedCommitMessage(reviewed.approval, 'card-gate').trim(),
    );
    assert.match(git(['log', '-1', '--format=%s', card.branch]), /^feat\(gate\): commit only the reviewed manifest$/);
  });

  it('blocks forbidden artifacts and leaves documentation to the auditor', () => {
    assert.equal(artifactsCheck(['src/node/a.js']).ok, true);
    assert.equal(artifactsCheck(['src/node/a.js', '.pilot-evidence/x.png']).ok, false);
  });

  it('verifies the stored approval without minting one, and refuses drift until revalidated', async () => {
    writeFile('src/a.js', 'export const a = 22;\n');
    let reviewed = await review();
    let approval = reviewed.approval;
    let verify = (overrides = {}) => verifyStoredCommitApproval({
      worktreePath: card.path,
      approval,
      manifest: ['src/a.js'],
      audit: APPROVED_AUDIT,
      revision: 'rev-1',
      ...overrides,
    });

    assert.equal(await verify(), null);
    assert.match(await verify({ manifest: ['src/a.js', 'other.js'] }), /reviewed manifest changed after the approval/);
    assert.match(await verify({ revision: 'rev-2' }), /artifacts changed after the approval \(rev-1 -> rev-2\)/);
    assert.match(await verify({ audit: { status: 'running' } }), /no approved independent audit/);
    assert.match(await verify({ approval: null }), /no commit approval is recorded/);
  });

  it('retries after the approved commit landed without a new review, and makes no second commit', async () => {
    writeFile('src/a.js', 'export const a = 23;\n');
    let reviewed = await review();
    let first = await commit(reviewed.approval);
    let approval = { ...reviewed.approval, committedSha: first.sha };
    let commitCount = git(['rev-list', '--count', card.branch]);

    let retry = await verifyStoredCommitApproval({
      worktreePath: card.path, approval, manifest: ['src/a.js'], audit: null, revision: 'rev-2',
    });
    assert.equal(retry, null, 'the committed approval is accepted without a new audit');

    let again = await commit(approval);
    assert.equal(again.ok, true);
    assert.equal(again.committed, false);
    assert.equal(again.sha, first.sha);
    assert.equal(git(['rev-list', '--count', card.branch]), commitCount, 'no second commit');
  });

  it('does not require a review when the card has no changes at all', async () => {
    assert.equal(await verifyStoredCommitApproval({ worktreePath: card.path, approval: null, manifest: null }), null);
  });

  it('stages only the listed manifest and leaves root-level evidence and unrelated changes outside Git', async () => {
    writeFile('src/a.js', 'export const a = 10;\n');
    writeFile('host-inventory.json', '{"hosts":[]}');
    writeFile('run-1.png', 'png');
    writeFile('notes/unrelated.md', 'not for this card');

    let reviewed = await review();
    assert.deepEqual(reviewed.paths, ['src/a.js']);
    assert.deepEqual([...reviewed.leftOutside].sort(), ['host-inventory.json', 'notes/unrelated.md', 'run-1.png']);

    let res = await commit(reviewed.approval);
    assert.equal(res.committed, true);
    assert.deepEqual(git(['show', '--name-only', '--format=', res.sha]).split('\n'), ['src/a.js']);
    assert.equal(git(['ls-tree', '-r', '--name-only', 'HEAD']).includes('host-inventory.json'), false);
  });

  it('refuses a manifest that lists evidence, secret or scratch paths', async () => {
    writeFile('src/a.js', 'export const a = 11;\n');
    writeFile('.env', 'TOKEN=x');
    let reviewed = await review(REVIEW_CHECKS, { manifest: ['src/a.js', '.env'] });
    assert.equal(reviewed.ok, false);
    assert.equal(reviewed.revalidate, true);
    assert.match(reviewed.reason, /forbidden paths in the commit manifest: \.env/);
    assert.equal(git(['diff', '--cached', '--name-only'], card.path), '', 'nothing is staged');
  });

  it('refuses a change made after the audit PASS until it is audited again', async () => {
    writeFile('src/a.js', 'export const a = 12;\n');
    let stale = await review(REVIEW_CHECKS, { revision: 'rev-2' });
    assert.equal(stale.ok, false);
    assert.equal(stale.revalidate, true);
    assert.match(stale.reason, /the artifacts changed after the audit \(rev-1 -> rev-2\)/);

    let unaudited = await review(REVIEW_CHECKS, { audit: { status: 'running' } });
    assert.match(unaudited.reason, /no approved independent audit/);

    let fresh = await review(REVIEW_CHECKS, { audit: { status: 'approved', artifactRevision: 'rev-2' }, revision: 'rev-2' });
    assert.equal(fresh.committable, true);
  });

  it('refuses a merge when the card branch holds a commit beyond the approved one', async () => {
    writeFile('src/a.js', 'export const a = 13;\n');
    let reviewed = await review();
    let first = await commit(reviewed.approval);
    writeFile('src/a.js', 'export const a = 14;\n');
    git(['add', '--', 'src/a.js'], card.path);
    git(['commit', '-qm', 'extra'], card.path);

    let refused = await mergeWorktree({ repoRoot, branch: card.branch, baseRef: 'main', message: 'merge', approvedCommit: first.sha });
    assert.equal(refused.ok, false);
    assert.match(refused.detail, /has commits beyond the approved commit/);
    assert.equal(git(['rev-parse', 'main']) === git(['rev-parse', card.branch]), false, 'the base is not merged into');
  });

  it('refuses changes that have no recorded manifest instead of moving them outside Git', async () => {
    writeFile('src/a.js', 'export const a = 15;\n');
    let unrecorded = await review(REVIEW_CHECKS, { manifest: null });
    assert.equal(unrecorded.ok, false);
    assert.equal(unrecorded.revalidate, true);
    assert.match(unrecorded.reason, /no reviewed commit manifest is recorded/);
    assert.equal(git(['rev-parse', card.branch]), git(['rev-parse', 'main']), 'no commit is made');
  });

  it('classifies private evidence by location and kind', () => {
    assert.equal(isPrivateEvidencePath('.pilot-evidence/x.png'), true);
    assert.equal(isPrivateEvidencePath('reports/run.log'), true);
    assert.equal(isPrivateEvidencePath('e2e/screenshots/home.png'), true);
    assert.equal(isPrivateEvidencePath('src/node/a.js'), false);
  });
});
