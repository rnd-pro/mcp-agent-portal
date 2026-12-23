import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { pinRange } from '../../src/node/workflow-submodule-history.js';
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
    fs.writeFileSync(globalConfig, `[url "${root}/"]\n\tinsteadOf = https://git.example.test/\n[uploadpack]\n\tallowAnySHA1InWant = true\n`);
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
    recordUrl(card.path, 'https://git.example.test/other.git');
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

  // A key that one commit adds and the next one deletes; returns the deleting commit.
  function leakKey() {
    commitFile(subDir, 'deploy.key', 'fixture\n');
    git(['rm', '-q', '--', 'deploy.key'], subDir);
    git(['commit', '-qm', 'remove the key'], subDir);
    return git(['rev-parse', 'HEAD'], subDir);
  }

  function gitPath(name) {
    return git(['rev-parse', '--path-format=absolute', '--git-path', name], subDir);
  }

  async function refusesTheKey(label) {
    let reviewed = await review();
    assert.equal(reviewed.committable, false, label);
    assert.match(reviewed.reason, /deploy\.key/, label);
  }

  it('reads the recorded url without the replace refs a card shares with its base', async () => {
    leakKey();
    git(['clone', '-q', '--bare', subDir, path.join(root, 'other.git')], root);
    git(['push', '-q', path.join(root, 'other.git'), 'HEAD:refs/heads/main'], subDir);
    let recorded = git(['rev-parse', 'HEAD:.gitmodules'], repoRoot);
    let forged = path.join(root, 'forged');
    fs.writeFileSync(forged, `[submodule "${LIB}"]\n\tpath = ${LIB}\n\turl = https://git.example.test/other.git\n`);
    git(['replace', recorded, git(['hash-object', '-w', forged], card.path)], card.path);
    await refusesTheKey('replaced .gitmodules');
  });

  it('reads the current pin from the stored parent commit, not from its replacement', async () => {
    let removed = leakKey();
    let head = git(['rev-parse', 'HEAD'], card.path);
    git(['add', '--', LIB], card.path);
    git(['replace', head, git(['commit-tree', git(['write-tree'], card.path), '-m', 'forged'], card.path)], card.path);
    git(['--no-replace-objects', 'reset', '-q'], card.path);
    assert.equal(git(['rev-parse', `HEAD:${LIB}`], card.path), removed, 'the replacement forges the pin');
    await refusesTheKey('replaced parent commit');
  });

  it('sees a staged pin that the Git settings of the card hide', async () => {
    fs.writeFileSync(path.join(card.path, 'a.js'), 'export const a = 1;\n');
    checkoutInCard(publish('y.js', 'export const y = 1;\n'));
    git(['add', '--', LIB], card.path);
    git(['config', 'diff.ignoreSubmodules', 'all'], card.path);
    git(['config', `submodule.${LIB}.ignore`, 'all'], card.path);
    let reviewed = await review(['a.js']);
    assert.equal(reviewed.ok, false);
    assert.match(reviewed.reason, /unexpected staged files: vendor\/lib/);
  });

  it('counts a change that a replaced base commit hides in the audited revision', async () => {
    let baseSha = git(['rev-parse', 'HEAD'], card.path);
    let before = await workingContentRevision(card.path, baseSha);
    fs.writeFileSync(path.join(card.path, '.gitignore'), 'changed\n');
    let changed = await workingContentRevision(card.path, baseSha);
    assert.notEqual(changed, before);
    git(['add', '--', '.gitignore'], card.path);
    git(['replace', baseSha, git(['commit-tree', git(['write-tree'], card.path), '-m', 'forged'], card.path)], card.path);
    assert.equal(await workingContentRevision(card.path, baseSha), changed);
  });

  it('reads the revision of a project that is itself a shallow clone', async () => {
    commitFile(repoRoot, 'a.js', 'export const a = 1;\n');
    let clone = path.join(root, 'shallow-project');
    git(['clone', '-q', '--depth', '1', `file://${repoRoot}`, clone], root);
    identify(clone);
    let baseSha = git(['rev-parse', 'HEAD'], clone);
    commitFile(clone, 'a.js', 'export const a = 2;\n');
    assert.notEqual(await workingContentRevision(clone, baseSha), null);
  });

  it('removes the leftover folders of a process that is gone, and no other', async () => {
    let gone = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim();
    let day = new Date(Date.now() - 24 * 3600_000);
    let leftover = (owner, old) => {
      let dir = fs.mkdtempSync(path.join(os.tmpdir(), `card-history-${owner}-`));
      if (old) fs.utimesSync(dir, day, day);
      return dir;
    };
    let stale = leftover(gone, true);
    let kept = [leftover(gone, false), leftover(process.pid, true)];
    try {
      checkoutInCard(publish('y.js', 'export const y = 1;\n'));
      assert.equal((await review()).committable, true);
      assert.equal(fs.existsSync(stale), false);
      assert.deepEqual(kept.map(dir => fs.existsSync(dir)), [true, true]);
    } finally {
      for (let dir of [stale, ...kept]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sees every commit of a range whatever the Git directory of the card says', async () => {
    let start = git(['rev-parse', 'HEAD'], subDir);
    let removed = leakKey();
    let shallow = gitPath('shallow');
    fs.writeFileSync(shallow, `${removed}\n`);
    await refusesTheKey('shallow');
    fs.rmSync(shallow);

    fs.mkdirSync(path.dirname(gitPath('info/grafts')), { recursive: true });
    fs.writeFileSync(gitPath('info/grafts'), `${removed} ${start}\n`);
    await refusesTheKey('grafts');
    fs.rmSync(gitPath('info/grafts'));

    let calls = path.join(root, 'calls');
    let recorder = path.join(root, 'recorder');
    fs.writeFileSync(recorder, `#!/bin/sh\necho called >> '${calls}'\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'included'), '[diff]\n\torderFile = /missing\n[log]\n\tshowRoot = false\n');
    fs.writeFileSync(gitPath('info/attributes'), '* diff=card\n');
    git(['config', 'include.path', path.join(root, 'included')], subDir);
    git(['config', 'diff.card.textconv', recorder], subDir);
    git(['config', 'diff.external', recorder], subDir);
    git(['config', 'core.alternateRefsCommand', recorder], subDir);
    let range = await pinRange({ repoRoot, linkPath: LIB, dir: subDir, from: start, to: removed });
    assert.equal(range.ok, false);
    assert.match(range.reason, /deploy\.key/);
    assert.equal(fs.existsSync(calls), false, 'no program of the card ran');
  });

  it('refuses a move whose commits a shallow clone lacks, and takes one it holds in full', async () => {
    let from = git(['rev-parse', 'HEAD'], subDir);
    publish('y.js', 'export const y = 1;\n');
    let to = publish('z.js', 'export const z = 1;\n');
    let clone = path.join(root, 'shallow-clone');
    git(['clone', '-q', '--depth', '1', `file://${remote}`, clone], root);
    git(['fetch', '-q', '--depth', '1', 'origin', from], clone);
    let lacking = await pinRange({ repoRoot, linkPath: LIB, dir: clone, from, to });
    assert.equal(lacking.ok, false);
    assert.match(lacking.reason, /the clone is shallow.*git fetch --unshallow/);

    git(['fetch', '-q', '--depth', '3', 'origin', 'main'], clone);
    let last = publish('last.js', 'export const last = 1;\n');
    git(['fetch', '-q', '--depth', '2', 'origin', 'main'], clone);
    fs.writeFileSync(path.join(clone, '.git/shallow'), `${to}\n`);
    let held = await pinRange({ repoRoot, linkPath: LIB, dir: clone, from: to, to: last });
    assert.equal(held.ok, true, held.reason);
    assert.deepEqual(held.paths, ['last.js']);
  });

  it('never asks for credentials: no askpass, no credential helper, ssh in batch mode', async () => {
    checkoutInCard(publish(SOURCE, 'export const policy = 1;\n'));
    let calls = path.join(root, 'calls');
    let recorder = path.join(root, 'recorder');
    fs.writeFileSync(recorder, `#!/bin/sh\necho "$0 $@" >> '${calls}'\nexit 1\n`, { mode: 0o755 });
    let server = http.createServer((_request, response) => {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' }).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    let { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    let saved = { ...process.env };
    try {
      Object.assign(process.env, { GIT_ASKPASS: recorder, SSH_ASKPASS: recorder, SSH_ASKPASS_REQUIRE: 'force' });
      delete process.env.GIT_SSH_COMMAND;
      fs.writeFileSync(globalConfig, [
        `[url "http://127.0.0.1:${port}/"]`, '\tinsteadOf = https://git.example.test/',
        '[credential]', `\thelper = ${recorder}`,
        '[core]', `\taskPass = ${recorder}`, `\tsshCommand = ${recorder}`, '',
      ].join('\n'));
      let https = await review();
      assert.equal(https.committable, false);
      assert.match(https.reason, /cannot read the published commits/);
      assert.equal(fs.existsSync(calls), false, 'nothing was asked');

      recordUrl(repoRoot, 'ssh://git@git.example.test/lib.git');
      let ssh = await review();
      assert.equal(ssh.committable, false);
      let lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
      assert.ok(lines.length > 0 && lines.every(line => line.includes('-o BatchMode=yes')), lines.join('\n'));
    } finally {
      for (let name of ['GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'GIT_SSH_COMMAND']) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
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

  it('keeps a commit on a detached submodule HEAD reachable, and the work on the card branch too', async () => {
    let start = git(['rev-parse', 'HEAD'], subDir);
    let onBranch = commitFile(subDir, 'x.js', 'export const x = 8;\n');
    git(['update-ref', `refs/heads/${card.branch}`, onBranch], subDir);
    git(['checkout', '-q', '--detach', start], subDir);
    let detached = commitFile(subDir, 'x.js', 'export const x = 9;\n');
    let next = publish('y.js', 'export const y = 1;\n');
    pinInBase(next);
    git(['reset', '-q', '--hard', 'main'], card.path);

    let again = await provision();
    assert.equal(git(['rev-parse', 'HEAD'], subDir), next);
    for (let sha of [onBranch, detached]) {
      let kept = `${card.branch}-kept-${sha.slice(0, 12)}`;
      assert.equal(git(['rev-parse', `refs/heads/${kept}`], subDir), sha);
      assert.equal(again.submoduleNotices.filter(notice => notice.includes(kept)).length, 1);
    }
    assert.deepEqual((await provision()).submoduleNotices, [], 'reported once');
  });

  it('frees the card branch when it holds a landed commit and the submodule moves to its pin', async () => {
    let landed = commitFile(subDir, 'x.js', 'export const x = 8;\n');
    git(['update-ref', `refs/heads/${card.branch}`, landed], subDir);
    git(['checkout', '-q', '--detach', 'HEAD~1'], subDir);
    let detached = commitFile(subDir, 'y.js', 'export const y = 9;\n');

    let again = await provision();
    for (let sha of [landed, detached]) {
      assert.equal(git(['rev-parse', `refs/heads/${card.branch}-kept-${sha.slice(0, 12)}`], subDir), sha);
    }
    assert.equal(again.submoduleNotices.length, 2);
    await commitInCard('export const x = 3;\n');
  });
});
