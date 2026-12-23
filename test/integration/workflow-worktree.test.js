import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { workingContentRevision, workingRevision } from '../../src/node/project-graph/technical-context.js';
import { excludeLocalArtifacts } from '../../src/node/workflow-worktree-excludes.js';
import {
  baseHead,
  branchAheadOfBase,
  cardMergeMessage,
  cardWorktreeRoot,
  commitWorktree,
  isGitRepo,
  listWorktrees,
  mergeWorktree,
  provisionWorktree,
  readWorktreeOwner,
  reapOrphanWorktrees,
  removeWorktree,
  resolveBaseRef,
  reviewCardCommit,
} from '../../src/node/workflow-worktree.js';

const APPROVED_CHECKS = {
  artifacts: { ok: true, detail: 'fixture' },
};

// Real-git integration: provisions actual worktrees in throwaway repos and exercises the full
// commit → merge → cleanup lifecycle plus the conflict-abort path. Subtests are consolidated and each
// uses a single repo to keep the git-spawn count low — real `git` startup dominates this file's runtime
// and dilates under concurrent suite load, so fewer spawns keeps it clear of the per-test timeout.
describe('workflow worktree isolation (real git)', () => {
  let repoRoot;
  let worktreeRoot;

  function git(args, cwd = repoRoot) {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    }).trim();
  }

  function writeFile(rel, contents, cwd = repoRoot) {
    fs.writeFileSync(path.join(cwd, rel), contents);
  }

  // The manifest is the card's changed paths, listed explicitly; the audit approves the revision as it is now.
  async function commitCard(c, title = 'card work', subject = 'feat(worktree): record card work') {
    await excludeLocalArtifacts(c.path);
    let listing = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all', '-z'], { cwd: c.path, encoding: 'utf-8' });
    let manifest = listing.split('\0').filter(Boolean).map(record => record.slice(3));
    let audit = { status: 'approved', artifactRevision: (await workingRevision(c.path))?.key ?? null };
    let review = await reviewCardCommit({
      worktreePath: c.path, repoRoot, targetBranch: 'main', manifest, message: { subject, body: '' }, title, audit,
      revision: audit.artifactRevision, reviewChecks: APPROVED_CHECKS,
    });
    return commitWorktree({
      worktreePath: c.path,
      repoRoot,
      baseRef: 'main',
      approval: review.approval ?? null,
      cardId: c.branch.split('/').pop(),
      title,
    });
  }

  beforeEach(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-repo-'));
    git(['init', '-q', '-b', 'main']);
    writeFile('a.txt', 'line1\nline2\n');
    writeFile('b.txt', 'beta\n');
    // Mirror reality: node_modules and the worktree root are gitignored.
    writeFile('.gitignore', 'node_modules/\n.agent-portal-worktrees/\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    // The configured identity the board must commit and merge as (the suite runs without a global config).
    git(['config', 'user.name', 'Repo Owner']);
    git(['config', 'user.email', 'owner@example.com']);
    worktreeRoot = cardWorktreeRoot(repoRoot);
  });

  afterEach(() => {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  });

  it('provisions an isolated worktree off base — idempotent, main tree clean, node_modules linked', async () => {
    fs.mkdirSync(path.join(repoRoot, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'node_modules', 'left-pad', 'index.js'), 'module.exports=1;');

    assert.equal(await isGitRepo(repoRoot), true);
    assert.equal(await isGitRepo(os.tmpdir()), false);
    assert.equal(await resolveBaseRef(repoRoot), 'main');

    let prov = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-1' });
    assert.equal(prov.ok, true);
    assert.equal(prov.branch, 'agent-portal/card-1');
    assert.equal(prov.baseRef, 'main');
    assert.equal(prov.reused, false);
    // The worktree must NOT live under .git/ — an agent harness commonly blocks all writes to /.git/
    // paths, which would stop a worker writing into its own worktree.
    assert.ok(!prov.path.split(path.sep).includes('.git'), 'worktree checkout is not under .git/');
    assert.ok(fs.existsSync(path.join(prov.path, 'a.txt')), 'worktree has the checked-out tree');
    assert.equal(fs.lstatSync(path.join(prov.path, 'node_modules')).isSymbolicLink(), true);
    assert.ok(fs.existsSync(path.join(prov.path, 'node_modules', 'left-pad', 'index.js')), 'deps resolve through the link');
    // The node_modules SYMLINK dodges the `node_modules/` directory gitignore, so it is excluded
    // per-worktree: it must NOT show up as a change (else a no-op card would look dirty and the symlink
    // could be committed + merged into base).
    assert.equal(git(['status', '--porcelain'], prov.path), '', 'node_modules is excluded from the worktree');
    // The worktree checkout lives under .git, so the main working tree stays clean.
    assert.equal(git(['status', '--porcelain']), '', 'main tree is unaffected by the worktree');

    let again = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-1' });
    assert.equal(again.reused, true, 'second provision reuses the same worktree');
    assert.equal(path.resolve(again.path), path.resolve(prov.path));
  });

  it('refreshes a clean reused worktree when the base advances before rerun', async () => {
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-rerun' });
    let oldHead = git(['rev-parse', 'HEAD'], c.path);

    writeFile('base-added.txt', 'from-main\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'advance base']);
    let newHead = git(['rev-parse', 'HEAD']);

    assert.notEqual(oldHead, newHead);
    assert.equal(fs.existsSync(path.join(c.path, 'base-added.txt')), false, 'the reused tree starts behind');

    let again = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-rerun' });
    assert.equal(again.reused, true);
    assert.equal(git(['rev-parse', 'HEAD'], c.path), newHead, 'clean reused worktree follows the base');
    assert.equal(fs.readFileSync(path.join(c.path, 'base-added.txt'), 'utf-8'), 'from-main\n');
  });

  it('does not reset a dirty reused worktree when the base advances', async () => {
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-dirty' });
    let oldHead = git(['rev-parse', 'HEAD'], c.path);
    writeFile('scratch.txt', 'worker-draft\n', c.path);
    let audited = await workingContentRevision(c.path, c.baseSha);

    writeFile('base-added.txt', 'from-main\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'advance base']);

    let again = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-dirty' });
    assert.equal(again.reused, true);
    assert.equal(git(['rev-parse', 'HEAD'], c.path), oldHead, 'dirty worktree keeps its original branch head');
    assert.equal(fs.readFileSync(path.join(c.path, 'scratch.txt'), 'utf-8'), 'worker-draft\n');
    assert.equal(fs.existsSync(path.join(c.path, 'base-added.txt')), false, 'dirty worktree is not reset under the worker');
    assert.equal(again.baseSha, oldHead, 'the recorded base is the one the content starts from');
    assert.equal(await workingContentRevision(c.path, again.baseSha), audited, 'an audit of this content still matches');
  });

  it('keeps the base of an audited artifact while its commit decision is open', async () => {
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-held' });
    writeFile('held.txt', 'card-change\n', c.path);
    let audited = await workingContentRevision(c.path, c.baseSha);
    assert.equal((await commitCard(c, 'card work')).committed, true);
    git(['merge', '-q', '--no-edit', c.branch]);
    writeFile('base-added.txt', 'from-main\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'advance base']);

    let held = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-held', heldBaseSha: c.baseSha });
    assert.equal(held.baseSha, c.baseSha);
    assert.equal(await workingContentRevision(c.path, held.baseSha), audited, 'the merged commit is the audited content');

    let next = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-held' });
    assert.equal(next.baseSha, git(['rev-parse', 'HEAD']), 'without a decision the clean checkout follows the base');
  });

  it('changes the content revision when the base changes a file of the card, but not for its own merged commit', async () => {
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-drift' });
    let revision = async () => workingContentRevision(c.path, c.baseSha, await baseHead(repoRoot, c.baseRef));
    let commitOnBase = (file, text) => {
      writeFile(file, text);
      git(['add', '-A']);
      git(['commit', '-qm', `change ${file}`]);
    };
    writeFile('drift.txt', 'card-change\n', c.path);
    let audited = await revision();
    assert.equal(audited, await workingContentRevision(c.path, c.baseSha));
    commitOnBase('elsewhere.txt', 'other work\n');
    assert.equal(await revision(), audited, 'other work on the base');

    assert.equal((await commitCard(c, 'card work')).committed, true);
    git(['merge', '-q', '--no-edit', c.branch]);
    assert.equal(await revision(), audited, 'the merged commit of the card');

    commitOnBase('drift.txt', 'someone else\n');
    let drifted = await revision();
    assert.notEqual(drifted, audited, 'a base commit that changes only the audited file');
    commitOnBase('elsewhere.txt', 'more\n');
    assert.equal(await revision(), drifted, 'an audit of the changed base stays valid until the next change');
  });

  it('does not reset a reused branch that already contains card commits', async () => {
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-ahead' });
    writeFile('a.txt', 'card-change\n', c.path);
    let commit = await commitCard(c, 'card work');
    assert.equal(commit.committed, true);
    let cardHead = git(['rev-parse', 'HEAD'], c.path);

    writeFile('base-added.txt', 'from-main\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'advance base']);

    let again = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-ahead' });
    assert.equal(again.reused, true);
    assert.equal(git(['rev-parse', 'HEAD'], c.path), cardHead, 'ahead branch keeps the card commit');
    assert.equal(fs.readFileSync(path.join(c.path, 'a.txt'), 'utf-8'), 'card-change\n');
    assert.equal(fs.existsSync(path.join(c.path, 'base-added.txt')), false, 'ahead branch is preserved for merge conflict handling');
  });

  it('isolates concurrent edits, merges clean, no-ops an empty commit, and reaps orphans', async () => {
    let c1 = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-1' });
    let c2 = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-2' });

    // An empty worktree commits nothing and is not ahead of base.
    let noop = await commitCard(c1, 'noop');
    assert.equal(noop.ok, true);
    assert.equal(noop.committed, false);
    assert.deepEqual(await branchAheadOfBase({ repoRoot, branch: c1.branch, baseRef: 'main' }), { ok: true, count: 0 });

    // Two cards edit DIFFERENT files — fully independent, both merge clean.
    writeFile('a.txt', 'line1-c1\nline2\n', c1.path);
    writeFile('b.txt', 'beta-c2\n', c2.path);
    let commit1 = await commitCard(c1, 'card-1 work');
    assert.equal(commit1.committed, true);
    assert.deepEqual(await branchAheadOfBase({ repoRoot, branch: c1.branch, baseRef: 'main' }), { ok: true, count: 1 });
    await commitCard(c2, 'card-2 work');

    let merge1 = await mergeWorktree({ repoRoot, branch: c1.branch, baseRef: 'main', message: 'merge card-1' });
    assert.equal(merge1.ok, true);
    assert.equal(merge1.merged, true);
    let merge2 = await mergeWorktree({ repoRoot, branch: c2.branch, baseRef: 'main', message: 'merge card-2' });
    assert.equal(merge2.ok, true);
    assert.equal(fs.readFileSync(path.join(repoRoot, 'a.txt'), 'utf-8'), 'line1-c1\nline2\n');
    assert.equal(fs.readFileSync(path.join(repoRoot, 'b.txt'), 'utf-8'), 'beta-c2\n');

    // The reaper removes the worktrees whose card is no longer live and keeps their branches.
    let removed = await reapOrphanWorktrees({ repoRoot, worktreeRoot, liveCardIds: new Set(['card-1']) });
    assert.deepEqual(removed.map(r => r.cardId), ['card-2']);
    let remaining = await listWorktrees(repoRoot);
    assert.ok(remaining.some(wt => wt.branch === 'agent-portal/card-1'));
    assert.ok(!fs.existsSync(c2.path), 'reaped worktree is gone');
    assert.ok(git(['rev-parse', '--verify', c2.branch]), 'the reaped card branch is kept');
  });

  it('keeps card worktrees out of a repo that does not ignore them, and reaps only its own in a shared repo', async () => {
    let bareRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-noignore-'));
    try {
      git(['init', '-q', '-b', 'main'], bareRepo);
      writeFile('a.txt', 'alpha\n', bareRepo);
      git(['add', 'a.txt'], bareRepo);
      git(['commit', '-qm', 'base'], bareRepo);
      let root = cardWorktreeRoot(bareRepo);
      let mine = await provisionWorktree({ repoRoot: bareRepo, worktreeRoot: root, cardId: 'mine', owner: 'install-a' });
      let theirs = await provisionWorktree({ repoRoot: bareRepo, worktreeRoot: root, cardId: 'theirs', owner: 'install-b' });
      let unmarked = await provisionWorktree({ repoRoot: bareRepo, worktreeRoot: root, cardId: 'unmarked' });
      assert.equal(git(['status', '--porcelain'], bareRepo), '', 'the card worktree root is not untracked in the base repo');
      assert.equal(await readWorktreeOwner(mine.path), 'install-a');
      assert.equal(await readWorktreeOwner(unmarked.path), null);
      assert.equal(git(['status', '--porcelain'], mine.path), '', 'the owner marker is not in the checkout');

      let removed = await reapOrphanWorktrees({
        repoRoot: bareRepo,
        worktreeRoot: root,
        liveCardIds: new Set(),
        owner: 'install-a',
        reapUnmarked: false,
      });
      assert.deepEqual(removed.map(item => item.cardId), ['mine']);
      assert.ok(fs.existsSync(theirs.path), 'another installation\'s worktree stays');
      assert.ok(fs.existsSync(unmarked.path), 'an unmarked worktree stays outside the project root');
      assert.ok(git(['rev-parse', '--verify', mine.branch], bareRepo), 'the reaped card branch is kept');
    } finally {
      fs.rmSync(bareRepo, { recursive: true, force: true });
    }
  });

  it('commits and merges as the configured identity, stages explicit paths, runs hooks and keeps branches', async () => {
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-pub' });
    writeFile('a.txt', 'line1-pub\nline2\n', c.path);
    fs.rmSync(path.join(c.path, 'b.txt'));
    fs.mkdirSync(path.join(c.path, 'docs', 'deep'), { recursive: true });
    writeFile('docs/deep/new.md', '# new\n', c.path);

    let commit = await commitCard(c, 'Fix the README link', 'docs(readme): fix the README link');
    assert.equal(commit.committed, true);
    assert.deepEqual([...commit.paths].sort(), ['a.txt', 'b.txt', 'docs/deep/new.md'], 'explicit paths, one per change');
    assert.equal(git(['log', '-1', '--format=%s', c.branch]), 'docs(readme): fix the README link', 'the reviewed subject is committed');
    assert.equal(git(['log', '-1', '--format=%an <%ae>|%cn <%ce>', c.branch]), 'Repo Owner <owner@example.com>|Repo Owner <owner@example.com>');
    assert.equal(
      git(['log', '-1', '--format=%B', c.branch]),
      'docs(readme): fix the README link\n\nCard: card-pub',
    );
    assert.equal(git(['status', '--porcelain'], c.path), '', 'every change is committed');

    assert.equal(
      cardMergeMessage({
        title: 'docs: list the runner modules',
        cardId: 'tracker-runner-doc',
        branch: 'agent-portal/tracker-runner-doc',
        baseRef: 'rnd-pro/a-long-feature-branch-name',
      }),
      'chore: merge agent-portal/tracker-runner-doc\n\ndocs: list the runner modules\n\nBase: rnd-pro/a-long-feature-branch-name\nCard: tracker-runner-doc\n',
      'a merge subject never cuts a branch name; a long base ref moves to the body',
    );
    let mergeMessage = cardMergeMessage({ title: 'Fix the README link', cardId: 'card-pub', branch: c.branch, baseRef: 'main' });
    let merge = await mergeWorktree({ repoRoot, branch: c.branch, baseRef: 'main', message: mergeMessage });
    assert.equal(merge.merged, true);
    assert.equal(merge.sha, git(['rev-parse', 'HEAD']));
    assert.equal(git(['log', '-1', '--format=%an <%ae>|%cn <%ce>|%s']), 'Repo Owner <owner@example.com>|Repo Owner <owner@example.com>|chore: merge agent-portal/card-pub into main');

    // 4F.10: a retry after a merge whose result was lost reports that merge instead of a silent no-op.
    let retried = await mergeWorktree({ repoRoot, branch: c.branch, baseRef: 'main', message: mergeMessage });
    assert.equal(retried.merged, false);
    assert.equal(retried.alreadyMerged, true);
    assert.equal(retried.sha, merge.sha, 'the existing merge commit is found again');
    assert.equal(git(['rev-parse', 'HEAD']), merge.sha, 'nothing is merged twice');

    await removeWorktree({ repoRoot, worktreePath: c.path, branch: c.branch });
    await reapOrphanWorktrees({ repoRoot, worktreeRoot, liveCardIds: new Set() });
    assert.equal(fs.existsSync(c.path), false, 'the worktree is removed');
    assert.equal(git(['rev-parse', c.branch]), commit.sha, 'the card branch is kept with its commit');

    // Hooks are honoured: a commit-msg hook that refuses the message refuses the board commit too.
    let hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-hooks-'));
    fs.writeFileSync(path.join(hooks, 'commit-msg'), '#!/bin/sh\necho "refused by hook" >&2\nexit 1\n', { mode: 0o755 });
    git(['config', 'core.hooksPath', hooks]);
    let refusedCard = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-hook' });
    writeFile('a.txt', 'line1-hook\nline2\n', refusedCard.path);
    let refused = await commitCard(refusedCard, 'chore: refused');
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /refused by hook/);
    fs.rmSync(hooks, { recursive: true, force: true });
  });

  it('commitWorktree skips the node_modules symlink and Project Graph cache files and never stages them', async () => {
    fs.mkdirSync(path.join(repoRoot, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'node_modules', 'pkg', 'i.js'), '1');
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-nm' });
    fs.mkdirSync(path.join(c.path, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(c.path, 'docs', 'note.md'), '# note\n');
    fs.writeFileSync(path.join(c.path, 'docs', '.project-graph-cache.json'), '{}');

    let res = await commitCard(c, 'docs note');
    assert.equal(res.ok, true, 'commit succeeds despite the node_modules symlink');
    assert.equal(res.committed, true);

    let tree = git(['ls-tree', '-r', '--name-only', c.branch]).split('\n');
    assert.ok(tree.includes('docs/note.md'), 'the doc is committed');
    assert.ok(!tree.some(p => p.startsWith('node_modules')), 'node_modules is never committed');
    assert.ok(!tree.some(p => p.endsWith('.project-graph-cache.json')), 'a Project Graph cache file is never committed');
  });

  it('aborts a conflicting merge, restores the base tree, and keeps the worktree for a human', async () => {
    let c1 = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-1' });
    let c2 = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-2' });

    // Both edit the SAME line of a.txt — the second merge must conflict.
    writeFile('a.txt', 'line1-c1\nline2\n', c1.path);
    writeFile('a.txt', 'line1-c2\nline2\n', c2.path);
    await commitCard(c1, 'card-1');
    await commitCard(c2, 'card-2');

    assert.equal((await mergeWorktree({ repoRoot, branch: c1.branch, baseRef: 'main', message: 'merge c1' })).ok, true);
    let merge2 = await mergeWorktree({ repoRoot, branch: c2.branch, baseRef: 'main', message: 'merge c2' });
    assert.equal(merge2.ok, false);
    assert.equal(merge2.conflict, true);
    assert.deepEqual(merge2.conflictFiles, ['a.txt']);

    // After abort the base tree is restored (card-1's content) and clean — no half-merge stranded.
    assert.equal(git(['status', '--porcelain']), '');
    assert.equal(fs.readFileSync(path.join(repoRoot, 'a.txt'), 'utf-8'), 'line1-c1\nline2\n');
    // card-2's worktree is untouched, ready for a human to resolve.
    assert.equal(fs.readFileSync(path.join(c2.path, 'a.txt'), 'utf-8'), 'line1-c2\nline2\n');
  });

  it('never reports "nothing to merge" when the ahead-count itself fails — committed work survives', async () => {
    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-1' });
    writeFile('a.txt', 'line1-c1\nline2\n', c.path);
    let commit = await commitCard(c, 'card-1 work');
    assert.equal(commit.committed, true);

    // The base ref recorded at provision time no longer resolves (renamed mid-flight). The merge must
    // FAIL — an ok:true here would send the publish tail straight to branch -D on unmerged commits.
    let count = await branchAheadOfBase({ repoRoot, branch: c.branch, baseRef: 'gone-base' });
    assert.equal(count.ok, false);
    let merge = await mergeWorktree({ repoRoot, branch: c.branch, baseRef: 'gone-base', message: 'merge c1' });
    assert.equal(merge.ok, false);
    assert.equal(merge.conflict, false);
    assert.match(merge.detail, /cannot determine commits ahead of base/);
    assert.equal(git(['rev-parse', '--verify', c.branch]).length > 0, true, 'card branch is intact');

    // A missing base ref is the same failure, not a silent zero.
    let noBase = await mergeWorktree({ repoRoot, branch: c.branch, baseRef: null, message: 'merge c1' });
    assert.equal(noBase.ok, false);

    // Crash-retry is the one benign case: the branch itself is gone because a prior pass already merged
    // and removed it — re-entry is a no-op success so the card can still close.
    await mergeWorktree({ repoRoot, branch: c.branch, baseRef: 'main', message: 'merge c1' });
    git(['worktree', 'remove', c.path, '--force']);
    git(['branch', '-D', c.branch]);
    let retry = await mergeWorktree({ repoRoot, branch: c.branch, baseRef: 'main', message: 'merge c1' });
    assert.equal(retry.ok, true);
    assert.equal(retry.merged, false);
    assert.match(retry.detail, /no longer exists/);
  });

  it('populates submodules and protects their local work during cleanup', async () => {
    let subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-'));
    try {
      git(['init', '-q', '-b', 'main'], subRepo);
      writeFile('lib.js', 'export default 1;\n', subRepo);
      git(['add', '-A'], subRepo);
      git(['commit', '-qm', 'sub base'], subRepo);
      git(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'vendor/sub']);
      git(['commit', '-qm', 'add submodule']);

      let owner = 'board';
      let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-sub', owner });
      assert.equal(c.ok, true);
      // Without submodule init the gitlink checks out as an EMPTY directory and any card whose build or
      // tests import through it fails ERR_MODULE_NOT_FOUND.
      assert.ok(fs.existsSync(path.join(c.path, 'vendor/sub/lib.js')), 'submodule content is checked out');
      // The populated submodule is not a change: a no-op card must still produce an empty diff.
      assert.equal(git(['status', '--porcelain'], c.path), '', 'worktree stays clean after submodule init');
      let remove = () => removeWorktree({
        repoRoot, worktreePath: c.path, branch: c.branch, baseRef: c.baseRef, owner,
      });
      git(['config', 'submodule.vendor/sub.ignore', 'all'], c.path);
      let dependency = path.join(c.path, 'vendor/sub');
      writeFile('notes.txt', 'user work', dependency);
      assert.equal((await remove()).code, 'uncommitted');
      assert.equal(fs.readFileSync(path.join(dependency, 'notes.txt'), 'utf8'), 'user work');
      git(['add', 'notes.txt'], dependency);
      git(['commit', '-qm', 'local change'], dependency);
      assert.equal((await remove()).code, 'uncommitted', 'the checkout moved beyond the gitlink');
      git(['switch', '-qc', 'user-work'], dependency);
      git(['checkout', '-q', '--detach', 'HEAD~'], dependency);
      assert.equal((await remove()).code, 'submodule_unpublished', 'a commit only this submodule has is kept');
      assert.equal(git(['show', 'user-work:notes.txt'], dependency), 'user work');
    } finally {
      fs.rmSync(subRepo, { recursive: true, force: true });
    }
  });

  it('repoints workspace package links of node_modules at the card checkout', async () => {
    fs.mkdirSync(path.join(repoRoot, 'packages/ws-pkg'), { recursive: true });
    writeFile('packages/ws-pkg/index.js', 'export default 1;\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'add workspace package']);
    fs.mkdirSync(path.join(repoRoot, 'node_modules/left-pad'), { recursive: true });
    fs.symlinkSync('../packages/ws-pkg', path.join(repoRoot, 'node_modules/ws-pkg'), 'dir');

    let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-ws-link' });
    assert.equal(c.ok, true);
    assert.equal(
      fs.realpathSync(path.join(c.path, 'node_modules/ws-pkg')),
      fs.realpathSync(path.join(c.path, 'packages/ws-pkg')),
    );
    assert.ok(fs.existsSync(path.join(c.path, 'node_modules/left-pad')));
    assert.equal(git(['status', '--porcelain'], c.path), '');
  });

  it('checks submodules out at the pinned revision even when the recorded URL lacks it', async () => {
    let subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-sub-'));
    try {
      git(['init', '-q', '-b', 'main'], subRepo);
      writeFile('lib.js', 'export default 1;\n', subRepo);
      git(['add', '-A'], subRepo);
      git(['commit', '-qm', 'sub base'], subRepo);
      git(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'vendor/sub']);
      let submodulePath = path.join(repoRoot, 'vendor/sub');
      writeFile('lib.js', 'export default 2;\n', submodulePath);
      git(['commit', '-aqm', 'local only'], submodulePath);
      let pinned = git(['rev-parse', 'HEAD'], submodulePath);
      git(['add', 'vendor/sub']);
      git(['commit', '-qm', 'pin submodule at a commit the recorded URL does not have']);

      let c = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-sub-pinned' });
      assert.equal(c.ok, true);
      assert.equal(git(['rev-parse', 'HEAD'], path.join(c.path, 'vendor/sub')), pinned);
      assert.equal(git(['status', '--porcelain'], c.path), '');
    } finally {
      fs.rmSync(subRepo, { recursive: true, force: true });
    }
  });
});
