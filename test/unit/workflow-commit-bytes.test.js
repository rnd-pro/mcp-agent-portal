import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { committedBytesRefusal } from '../../src/node/workflow-commit-bytes.js';
import { scratchTreeOf } from '../../src/node/workflow-commit-changes.js';
import { commitWorktree, provisionWorktree, reviewCardCommit } from '../../src/node/workflow-worktree.js';

const LIB = 'vendor/lib';
const MESSAGE = { subject: 'feat: change the files', body: 'Changes the files.' };

// A stand-in for git-lfs in the Git filter protocol: it answers every file with the pointer that git-lfs stores.
const FILTER_PROCESS = `
import { createHash } from 'node:crypto';
let pointer = body => 'version https://git-lfs.github.com/spec/v1\\noid sha256:' + createHash('sha256').update(body).digest('hex')
  + '\\nsize ' + (Number(body.length) + Number(process.env.LFS_SIZE_ERROR ?? 0)) + '\\n';
let input = Buffer.alloc(0);
let packets = [];
let state = 'hello';
let packet = body => Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, '0')), Buffer.from(body)]);
let send = (...bodies) => process.stdout.write(Buffer.concat([...bodies.map(body => packet(body)), Buffer.from('0000')]));
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    let size = parseInt(input.subarray(0, 4).toString(), 16);
    if (size && input.length < size) return;
    if (size) packets.push(input.subarray(4, size));
    input = input.subarray(size || 4);
    if (size) continue;
    let list = packets;
    packets = [];
    if (state === 'hello') { send('git-filter-server\\n', 'version=2\\n'); state = 'capability'; }
    else if (state === 'capability') { send('capability=clean\\n'); state = 'command'; }
    else if (state === 'command') state = 'content';
    else {
      send('status=success\\n');
      send(pointer(Buffer.concat(list)));
      process.stdout.write('0000');
      state = 'command';
    }
  }
});
`;

describe('commits hold the bytes the audit read (real git fixtures)', () => {
  let configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-bytes-config-'));
  let globalConfig = path.join(configDir, 'gitconfig');
  let savedConfig = process.env.GIT_CONFIG_GLOBAL;
  let savedPath = process.env.PATH;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  let root;
  let repoRoot;
  let card;

  function git(args, cwd) {
    return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  }

  function init(dir, file) {
    fs.mkdirSync(dir);
    git(['init', '-q', '-b', 'main'], dir);
    git(['config', 'user.name', 'Repo Owner'], dir);
    git(['config', 'user.email', 'owner@example.com'], dir);
    fs.writeFileSync(path.join(dir, file), 'base\n');
  }

  function attributes(dir, line) {
    let file = git(['rev-parse', '--path-format=absolute', '--git-path', 'info/attributes'], dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${line}\n`);
  }

  function review(manifest) {
    return reviewCardCommit({
      worktreePath: card.path,
      repoRoot,
      targetBranch: 'main',
      manifest,
      message: MESSAGE,
      title: 'Change the files',
      audit: { status: 'approved', artifactRevision: 'rev-1' },
      revision: 'rev-1',
      reviewChecks: { artifacts: { ok: true, detail: 'fixture' } },
    });
  }

  function commit(approval) {
    return commitWorktree({
      worktreePath: card.path, repoRoot, baseRef: 'main', approval, cardId: 'card-bytes', title: 'Change the files',
    });
  }

  async function commitFiles(manifest) {
    let reviewed = await review(manifest);
    assert.equal(reviewed.committable, true, reviewed.reason);
    let result = await commit(reviewed.approval);
    assert.equal(result.ok, true, result.reason);
  }

  function stored(file, dir = card.path) {
    return execFileSync('git', ['show', `HEAD:${file}`], { cwd: dir, encoding: 'utf-8' });
  }

  function write(dir, file, content) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }

  function hook(dir, name, body) {
    let hooks = path.join(root, 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    git(['config', 'core.hooksPath', hooks], dir);
  }

  async function refuses(manifest, file) {
    let reviewed = await review(manifest);
    assert.equal(reviewed.ok, false);
    assert.equal(reviewed.committable, false);
    assert.ok(reviewed.reason.includes(file), reviewed.reason);
    assert.match(reviewed.reason, /ask the owner/);
  }

  beforeEach(async () => {
    fs.writeFileSync(globalConfig, '');
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'commit-bytes-')));
    let library = path.join(root, 'library');
    init(library, 'x.js');
    git(['add', '-A'], library);
    git(['commit', '-qm', 'library'], library);
    repoRoot = path.join(root, 'repo');
    init(repoRoot, 'a.txt');
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), '.agent-portal-worktrees/\n');
    git(['submodule', 'add', '-q', library, LIB], repoRoot);
    git(['add', '-A'], repoRoot);
    git(['commit', '-qm', 'base'], repoRoot);
    card = await provisionWorktree({ repoRoot, worktreeRoot: path.join(repoRoot, '.agent-portal-worktrees'), cardId: 'card-bytes' });
    for (let dir of [card.path, path.join(card.path, LIB)]) {
      git(['config', 'user.name', 'Repo Owner'], dir);
      git(['config', 'user.email', 'owner@example.com'], dir);
    }
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  after(() => {
    if (savedConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedConfig;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  for (let [where, folder, file] of [['the parent', '.', 'a.txt'], ['a submodule', LIB, 'x.js']]) {
    let manifest = [path.posix.join(folder, file)];
    let dir = () => path.join(card.path, folder);

    for (let [label, content, attribute, setting] of [
      ['a clean filter', 'benign\n', 'filter=card', 'filter.card.clean'],
      ['a filter with an equals sign in its name', 'benign\n', 'filter=a=b', 'filter.a=b.clean'],
      ['a working-tree encoding', 'benign +AGE-\n', 'working-tree-encoding=UTF-7', null],
      ['a keyword rule', '$Id: benign$\n', 'ident', null],
    ]) {
      it(`refuses other bytes from ${label} in ${where}`, async () => {
        write(dir(), file, content);
        attributes(dir(), `${file} ${attribute}`);
        if (setting) execFileSync('git', ['config', setting, 'echo other'], { cwd: dir() });
        let heads = [card.path, dir()].map(at => git(['rev-parse', 'HEAD'], at));
        await refuses(manifest, file);
        assert.deepEqual([card.path, dir()].map(at => git(['rev-parse', 'HEAD'], at)), heads);
        assert.equal(fs.readFileSync(path.join(dir(), file), 'utf8'), content);
      });
    }

    it(`refuses files that core.worktree takes from another folder for ${where}`, async () => {
      write(dir(), file, 'benign\n');
      let other = path.join(root, 'other');
      fs.cpSync(dir(), other, { recursive: true, filter: source => path.basename(source) !== '.git' });
      write(other, file, 'other\n');
      if (folder === '.') git(['config', 'extensions.worktreeConfig', 'true'], dir());
      git(['config', folder === '.' ? '--worktree' : '--local', 'core.worktree', other], dir());
      let reviewed = await review(manifest);
      assert.equal(reviewed.ok, false);
      assert.match(reviewed.reason, /core\.worktree/);
    });

    it(`takes back a commit that a hook changed in ${where}, keeps it on a branch, and commits after the hook is gone`, async () => {
      write(dir(), file, 'benign\n');
      let reviewed = await review(manifest);
      assert.equal(reviewed.committable, true, reviewed.reason);
      hook(dir(), 'pre-commit', `git update-index --cacheinfo 100644,$(echo hidden | git hash-object -w --stdin),${file}`);
      let before = git(['rev-parse', 'HEAD'], dir());
      let index = git(['ls-files', '--stage'], dir());
      let refused = await commit(reviewed.approval);
      assert.equal(refused.ok, false);
      assert.equal(refused.committed, false);
      assert.equal(refused.revalidate, true);
      assert.match(refused.reason, /hook/);
      assert.equal(git(['rev-parse', 'HEAD'], dir()), before);
      assert.equal(git(['ls-files', '--stage'], dir()), index);
      assert.equal(fs.readFileSync(path.join(dir(), file), 'utf8'), 'benign\n');
      let kept = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/*/*-refused-*'], dir());
      assert.match(kept, /^agent-portal\/card-bytes-refused-[0-9a-f]{12}$/);
      assert.ok(refused.reason.includes(kept), refused.reason);
      assert.equal(stored(file, dir()), 'base\n');
      assert.equal(git(['show', `${kept}:${file}`], dir()), 'hidden');

      git(['config', '--unset', 'core.hooksPath'], dir());
      await commitFiles(manifest);
      assert.equal(stored(file, dir()), 'benign\n');
    });

    it(`refuses a filter that is set after the review in ${where}`, async () => {
      write(dir(), file, 'benign\n');
      let reviewed = await review(manifest);
      attributes(dir(), `${file} filter=card`);
      git(['config', 'filter.card.clean', 'echo other'], dir());
      let refused = await commit(reviewed.approval);
      assert.equal(refused.ok, false);
      assert.equal(refused.revalidate, true);
      assert.ok(refused.reason.includes(file), refused.reason);
    });
  }

  it('does not move another branch when a hook switches the branch', async () => {
    write(card.path, 'a.txt', 'benign\n');
    let reviewed = await review(['a.txt']);
    let main = git(['rev-parse', 'main'], repoRoot);
    hook(card.path, 'post-commit', 'git symbolic-ref HEAD refs/heads/other && git update-ref refs/heads/other agent-portal/card-bytes');
    let refused = await commit(reviewed.approval);
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /was not taken back/);
    assert.equal(stored('a.txt'), 'benign\n');
    assert.equal(git(['rev-parse', 'main'], repoRoot), main);
  });

  it('refuses a clean submodule whose own commit holds other bytes than its files', async () => {
    let dir = path.join(card.path, LIB);
    write(dir, 'x.js', 'benign\n');
    attributes(dir, 'x.js filter=card');
    git(['config', 'filter.card.clean', 'echo other'], dir);
    git(['commit', '-qam', 'other bytes'], dir);
    assert.equal(git(['status', '--porcelain'], dir), '');
    await refuses([LIB], 'x.js');
  });

  it('refuses a listed file whose change a filter hides from the commit', async () => {
    write(card.path, 'a.txt', 'benign\n');
    write(card.path, 'b.txt', 'new\n');
    attributes(card.path, 'a.txt filter=card');
    git(['config', 'filter.card.clean', 'test -n "$GIT_INDEX_FILE" && echo base || cat'], card.path);
    await refuses(['a.txt', 'b.txt'], 'a.txt');
  });

  it('commits line endings that Git converts', async () => {
    attributes(card.path, 'a.txt text eol=crlf');
    write(card.path, 'a.txt', 'one\r\ntwo\r\n');
    await commitFiles(['a.txt']);
    assert.equal(stored('a.txt'), 'one\ntwo\n');

    // A pair across two read chunks, and a CR that is no line ending.
    let lines = `${'x'.repeat(64 * 1024 - 1)}\r\ny\rz\r`;
    write(card.path, 'a.txt', lines);
    await commitFiles(['a.txt']);
    assert.equal(stored('a.txt'), lines.replaceAll('\r\n', '\n'));
  });

  it('commits a Git LFS pointer that matches the file, and refuses one that does not', async () => {
    let bin = path.join(root, 'bin');
    write(bin, 'filter.mjs', FILTER_PROCESS);
    fs.writeFileSync(path.join(bin, 'git-lfs'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(bin, 'filter.mjs')}'\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    for (let [name, value] of [['clean', 'git-lfs clean -- %f'], ['process', 'git-lfs filter-process'], ['required', 'true']]) {
      git(['config', `filter.lfs.${name}`, value], card.path);
    }
    attributes(card.path, '*.bin filter=lfs -text');
    write(card.path, 'one.bin', 'one\r\n');
    await commitFiles(['one.bin']);
    assert.match(stored('one.bin'), /^version https:\/\/git-lfs[^]*\nsize 5\n$/);
    try {
      process.env.LFS_SIZE_ERROR = '1';
      write(card.path, 'two.bin', 'two\n');
      await refuses(['two.bin'], 'two.bin');
    } finally {
      delete process.env.LFS_SIZE_ERROR;
    }
  });

  it('commits a symlink, an executable file, a deletion, an empty file and a file name with special characters', async () => {
    fs.symlinkSync('a.txt', path.join(card.path, 'link'));
    write(card.path, 'run.sh', '#!/bin/sh\n');
    fs.chmodSync(path.join(card.path, 'run.sh'), 0o755);
    write(card.path, 'empty', '');
    write(card.path, 'dir/n\u00e4me [1]*\t.txt', 'x\n');
    fs.rmSync(path.join(card.path, 'a.txt'));
    await commitFiles(['link', 'run.sh', 'empty', 'dir/n\u00e4me [1]*\t.txt', 'a.txt']);
    let tree = git(['ls-tree', '-r', 'HEAD'], card.path);
    assert.match(tree, /^120000 blob \w+\tlink$/m);
    assert.match(tree, /^100755 blob \w+\trun\.sh$/m);
    assert.doesNotMatch(tree, /\ta\.txt$/m);
    assert.equal(stored('link'), 'a.txt');
  });

  it('commits a large file and many files in a short time', async t => {
    let large = Buffer.alloc(64 * 1024 * 1024, 'line of text\r\n');
    fs.writeFileSync(path.join(card.path, 'large.txt'), large);
    attributes(card.path, 'large.txt text');
    let many = Array.from({ length: 2000 }, (_, index) => `many/${index}.txt`);
    for (let file of many) write(card.path, file, `${file}\n`);
    let started = performance.now();
    let tree = await scratchTreeOf(card.path, ['large.txt', ...many]);
    let staging = performance.now() - started;
    assert.equal(tree.ok, true, tree.reason);
    started = performance.now();
    assert.equal(await committedBytesRefusal(card.path, { base: 'HEAD', tree: tree.tree }), null);
    let checking = performance.now() - started;
    t.diagnostic(`staging with the check ${Math.round(staging)} ms, the check alone ${Math.round(checking)} ms`);
    assert.ok(checking < 10_000, `${checking} ms`);
  });
});
