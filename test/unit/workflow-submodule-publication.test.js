import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { commitWorktree, provisionWorktree, reviewCardCommit } from '../../src/node/workflow-worktree.js';

const LIB_URL = 'https://git.example.test/lib.git';
const LIB = 'vendor/lib';
const SOURCE = 'src/sandbox/policy.js';
const MESSAGE = { subject: 'chore(lib): update the library', body: 'Moves the library.' };

// A submodule with a published remote: which commits of a pin move the path policy judges, and which checkout a card
// gets when its base moved on. The global Git config sends the recorded URL to a temporary bare repository.
describe('submodule pins against the published remote (real git fixtures)', () => {
  let configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-publication-config-'));
  let globalConfig = path.join(configDir, 'gitconfig');
  let previousConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  let root;
  let repoRoot;
  let remote;
  let author;
  let card;
  let subDir;

  function git(args, cwd) {
    return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function identify(dir) {
    git(['config', 'user.name', 'Repo Owner'], dir);
    git(['config', 'user.email', 'owner@example.com'], dir);
  }

  function commitFile(dir, file, content) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
    git(['add', '-f', '--', file], dir);
    git(['commit', '-qm', `change ${file}`], dir);
    return git(['rev-parse', 'HEAD'], dir);
  }

  function publish(file, content) {
    let sha = commitFile(author, file, content);
    git(['push', '-q', remote, 'HEAD:refs/heads/main'], author);
    return sha;
  }

  function recordUrl(dir, url) {
    git(['config', '-f', '.gitmodules', `submodule.${LIB}.url`, url], dir);
    git(['commit', '-qm', 'record the library url', '--', '.gitmodules'], dir);
  }

  function pinInBase(sha) {
    let dir = path.join(repoRoot, LIB);
    git(['fetch', '-q', remote, 'main'], dir);
    git(['checkout', '-q', '--detach', sha], dir);
    git(['commit', '-qam', 'move the library'], repoRoot);
  }

  function checkoutInCard(sha) {
    git(['fetch', '-q', remote, sha], subDir);
    git(['checkout', '-q', '--detach', sha], subDir);
  }

  function review(manifest = [LIB]) {
    return reviewCardCommit({
      worktreePath: card.path,
      repoRoot,
      targetBranch: 'main',
      manifest,
      message: MESSAGE,
      title: 'Update the library',
      audit: { status: 'approved', artifactRevision: 'rev-1' },
      revision: 'rev-1',
      reviewChecks: { artifacts: { ok: true, detail: 'fixture' } },
    });
  }

  function provision() {
    return provisionWorktree({ repoRoot, worktreeRoot: path.join(repoRoot, '.agent-portal-worktrees'), cardId: 'card-pin' });
  }

  async function commitInCard(content) {
    fs.writeFileSync(path.join(subDir, 'x.js'), content);
    let reviewed = await review([`${LIB}/x.js`]);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let result = await commitWorktree({
      worktreePath: card.path, repoRoot, baseRef: 'main', approval: reviewed.approval, cardId: 'card-pin', title: 'Update the library',
    });
    assert.equal(result.ok, true, result.reason);
    return git(['rev-parse', 'HEAD'], subDir);
  }

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sub-publication-')));
    remote = path.join(root, 'lib.git');
    author = path.join(root, 'author');
    repoRoot = path.join(root, 'repo');
    fs.writeFileSync(globalConfig, `[url "${remote}"]\n\tinsteadOf = ${LIB_URL}\n[uploadpack]\n\tallowAnySHA1InWant = true\n`);
    git(['init', '-q', '--bare', '-b', 'main', remote], root);
    git(['init', '-q', '-b', 'main', author], root);
    identify(author);
    publish('x.js', 'export const x = 1;\n');
    git(['init', '-q', '-b', 'main', repoRoot], root);
    identify(repoRoot);
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), '.agent-portal-worktrees/\n');
    git(['add', '-A'], repoRoot);
    git(['submodule', 'add', '-q', remote, LIB], repoRoot);
    git(['commit', '-qm', 'base'], repoRoot);
    recordUrl(repoRoot, LIB_URL);
    card = await provision();
    subDir = path.join(card.path, LIB);
    identify(card.path);
    identify(subDir);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  after(() => {
    if (previousConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousConfig;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('accepts a published pin move over a forbidden path, also when the remote has moved on', async () => {
    let published = publish(SOURCE, 'export const policy = 1;\n');
    checkoutInCard(published);
    let atTip = await review();
    assert.equal(atTip.committable, true, atTip.reason);
    assert.deepEqual(atTip.pinMoves[0].paths, [SOURCE]);

    publish('y.js', 'export const y = 1;\n');
    let behindTip = await review();
    assert.equal(behindTip.committable, true, behindTip.reason);
  });

  it('judges only the unpublished commits of a move by their paths', async () => {
    checkoutInCard(publish(SOURCE, 'export const policy = 1;\n'));
    commitFile(subDir, 'x.js', 'export const x = 2;\n');
    let allowed = await review();
    assert.equal(allowed.committable, true, allowed.reason);

    commitFile(subDir, 'deploy.key', 'fixture\n');
    let refused = await review();
    assert.equal(refused.committable, false);
    assert.match(refused.reason, /deploy\.key/);
    assert.equal(refused.reason.includes(SOURCE), false, 'the published path is not named');
  });

  it('does not believe refs, urls or rewrites that the card can write', async () => {
    commitFile(subDir, 'deploy.key', 'fixture\n');
    let other = path.join(root, 'other.git');
    git(['clone', '-q', '--bare', subDir, other], root);
    git(['push', '-q', other, 'HEAD:refs/heads/main'], subDir);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], subDir);
    git(['remote', 'set-url', 'origin', other], subDir);
    git(['config', `url.${other}.insteadOf`, LIB_URL], subDir);
    git(['config', `url.${other}.insteadOf`, LIB_URL], card.path);
    git(['config', `submodule.${LIB}.url`, other], card.path);
    recordUrl(card.path, other);
    let reviewed = await review();
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /deploy\.key/);
  });

  it('keeps the check and says why when the remote cannot be read or its url is not allowed', async () => {
    checkoutInCard(publish(SOURCE, 'export const policy = 1;\n'));
    fs.renameSync(remote, `${remote}.away`);
    let unreachable = await review();
    assert.equal(unreachable.committable, false);
    assert.match(unreachable.reason, /src\/sandbox\/policy\.js.*cannot read the published commits/);

    fs.renameSync(`${remote}.away`, remote);
    for (let url of [remote, `file://${remote}`, '../lib.git', 'ext::sh -c true', 'http://git.example.test/lib.git']) {
      recordUrl(repoRoot, url);
      let refused = await review();
      assert.equal(refused.committable, false, url);
      assert.match(refused.reason, /only an https or ssh url/, url);
    }
  });

  it('reads the commits of a range as they are, not as a replace ref shows them', async () => {
    let start = git(['rev-parse', 'HEAD'], subDir);
    let leaking = commitFile(subDir, 'deploy.key', 'fixture\n');
    git(['rm', '-q', '--', 'deploy.key'], subDir);
    git(['commit', '-qm', 'remove the key'], subDir);
    git(['replace', leaking, git(['commit-tree', `${start}^{tree}`, '-p', start, '-m', 'harmless'], subDir)], subDir);
    let reviewed = await review();
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /deploy\.key/);
  });

  it('names a pin that drops commits of the current pin as a rewind', async () => {
    let old = git(['rev-parse', 'HEAD'], subDir);
    let current = publish('x.js', 'export const x = 2;\n');
    checkoutInCard(current);
    git(['commit', '-qm', 'pin the update', '--', LIB], card.path);
    git(['checkout', '-q', '--detach', old], subDir);
    let reviewed = await review();
    assert.equal(reviewed.committable, true, reviewed.reason);
    assert.equal(reviewed.pinMoves[0].rewind, true);
    assert.deepEqual(reviewed.pinMoves[0].dropped, [`${current.slice(0, 12)} change x.js`]);
    assert.match(reviewed.warnings.join('\n'), new RegExp(`${LIB} is a rewind.*drops 1 commit`));
  });

  it('gives a card the pin of its base after its own submodule commit was merged, and builds on it', async () => {
    let merged = await commitInCard('export const x = 2;\n');
    git(['push', '-q', remote, 'HEAD:refs/heads/main'], subDir);
    git(['pull', '-q', remote, 'main'], author);
    let next = publish('y.js', 'export const y = 1;\n');
    git(['merge', '-q', '--no-edit', card.branch], repoRoot);
    pinInBase(next);

    let again = await provision();
    assert.equal(git(['rev-parse', 'HEAD'], subDir), next);
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], subDir), merged);
    assert.deepEqual(again.submoduleNotices, []);
    assert.notEqual(await workingContentRevision(card.path, again.baseSha), null);
    let sha = await commitInCard('export const x = 3;\n');
    assert.equal(git(['rev-parse', `${sha}^`], subDir), next);
  });

  it('keeps unmerged submodule work reachable and reports it when the base pin does not contain it', async () => {
    let unmerged = commitFile(subDir, 'x.js', 'export const x = 9;\n');
    git(['update-ref', `refs/heads/${card.branch}`, unmerged], subDir);
    let next = publish('y.js', 'export const y = 1;\n');
    pinInBase(next);
    git(['reset', '-q', '--hard', 'main'], card.path);

    let again = await provision();
    assert.equal(git(['rev-parse', 'HEAD'], subDir), next);
    let kept = `${card.branch}-kept-${unmerged.slice(0, 12)}`;
    assert.equal(git(['rev-parse', `refs/heads/${kept}`], subDir), unmerged);
    assert.equal(again.submoduleNotices.length, 1);
    assert.ok(again.submoduleNotices[0].includes(LIB) && again.submoduleNotices[0].includes(kept));
    let sha = await commitInCard('export const x = 3;\n');
    assert.equal(git(['rev-parse', `${sha}^`], subDir), next);
    assert.deepEqual((await provision()).submoduleNotices, [], 'reported once');
  });
});
