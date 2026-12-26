import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { committedBytesRefusal } from '../../src/node/workflow-commit-bytes.js';
import { scratchTreeOf, stagedPaths, withIndexRollback } from '../../src/node/workflow-commit-changes.js';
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

  function refusedBranches(dir) {
    return git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/agent-portal/card-bytes-refused-*'], dir).split('\n').filter(Boolean);
  }

  // A commit of the submodule and its checkout, as an update of the library brings them.
  function moveLibrary(change) {
    let dir = path.join(card.path, LIB);
    change(dir);
    git(['commit', '-qm', 'update'], dir);
    assert.equal(git(['status', '--porcelain'], dir), '');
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

  // A file and an index of the same second, then an edit of the same size in that second.
  function editWithinSecond(fraction) {
    let second = Math.floor(Date.now() / 1000) - 60;
    let file = path.join(repoRoot, 'a.txt');
    // The change time of a file cannot be set.
    git(['config', 'core.trustctime', 'false'], repoRoot);
    fs.utimesSync(file, second, second);
    git(['update-index', '--refresh'], repoRoot);
    fs.utimesSync(path.join(repoRoot, '.git/index'), second + fraction, second + fraction);
    fs.writeFileSync(file, 'edit\n');
    fs.utimesSync(file, second, second);
  }

  for (let fraction of [0, 0.9997]) {
    it(`stages an edit of the same size made within the same second as the index (${fraction} s)`, async () => {
      editWithinSecond(fraction);
      let tree = await scratchTreeOf(repoRoot, ['a.txt']);
      assert.equal(tree.ok, true, tree.reason);
      assert.equal(git(['show', `${tree.tree}:a.txt`], repoRoot), 'edit');
    });

    it(`sees such an edit after a refused commit (${fraction} s)`, async () => {
      editWithinSecond(fraction);
      await withIndexRollback(repoRoot, async () => ({ ok: false, committed: false }));
      assert.deepEqual((await stagedPaths(repoRoot)).paths, []);
      assert.equal(git(['diff-files', '--name-only'], repoRoot), 'a.txt');
    });
  }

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
      let kept = refusedBranches(dir());
      assert.ok(kept.every(branch => refused.reason.includes(branch)), refused.reason);
      assert.equal(stored(file, dir()), 'base\n');
      assert.deepEqual(kept.map(branch => git(['show', `${branch}:${file}`], dir())).sort(), ['benign', 'hidden']);

      git(['config', '--unset', 'core.hooksPath'], dir());
      await commitFiles(manifest);
      assert.equal(stored(file, dir()), 'benign\n');
    });

    it(`takes back a commit when a hook adds a second one in ${where}`, async () => {
      write(dir(), file, 'benign\n');
      let reviewed = await review(manifest);
      hook(dir(), 'post-commit', 'test -n "$AGAIN" || AGAIN=1 git commit -q --allow-empty -m second');
      let before = git(['rev-parse', 'HEAD'], dir());
      let refused = await commit(reviewed.approval);
      assert.equal(refused.ok, false);
      assert.match(refused.reason, /does not follow the reviewed base/);
      assert.equal(git(['rev-parse', 'HEAD'], dir()), before);
      let subjects = refusedBranches(dir()).map(branch => git(['log', '-1', '--format=%s', branch], dir()));
      assert.deepEqual(subjects.sort(), [MESSAGE.subject, 'second']);
    });

    it(`keeps the reviewed content on a branch when a hook leaves it on none in ${where}`, async () => {
      write(dir(), file, 'benign\n');
      let reviewed = await review(manifest);
      hook(dir(), 'post-commit', 'git checkout -q -B other HEAD~1');
      let refused = await commit(reviewed.approval);
      assert.equal(refused.ok, false);
      assert.match(refused.reason, /not taken back/);
      let [kept, ...more] = refusedBranches(dir());
      assert.deepEqual(more, []);
      assert.ok(refused.reason.includes(kept), refused.reason);
      assert.equal(git(['show', `${kept}:${file}`], dir()), 'benign');
      assert.equal(git(['log', '-1', '--format=%s', kept], dir()), MESSAGE.subject);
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

  for (let [label, prepare, change] of [
    ['renames a file by case only', () => {}, dir => git(['mv', 'x.js', 'X.js'], dir)],
    ['replaces a folder by a symlink', dir => {
      write(dir, 'folder/one.js', 'one\n');
      write(dir, 'other/one.js', 'one\n');
    }, dir => {
      fs.rmSync(path.join(dir, 'folder'), { recursive: true });
      fs.symlinkSync('other', path.join(dir, 'folder'));
      git(['add', '-A'], dir);
    }],
    ['stops tracking a file that stays on disk', dir => write(dir, 'build/out.js', 'built\n'), dir => {
      git(['rm', '-q', '--cached', 'build/out.js'], dir);
      write(dir, '.gitignore', 'build/\n');
      git(['add', '.gitignore'], dir);
    }],
  ]) {
    it(`accepts a submodule update that ${label}`, async () => {
      let dir = path.join(card.path, LIB);
      prepare(dir);
      git(['add', '-A'], dir);
      git(['commit', '-q', '--allow-empty', '-m', 'before'], dir);
      git(['add', LIB], card.path);
      git(['commit', '-qm', 'before'], card.path);
      moveLibrary(change);
      await commitFiles([LIB]);
    });
  }

  it('commits a rename by case only and a folder replaced by a symlink', async () => {
    write(card.path, 'folder/one.js', 'one\n');
    write(card.path, 'other/one.js', 'one\n');
    git(['add', '-A'], card.path);
    git(['commit', '-qm', 'before'], card.path);
    git(['mv', 'a.txt', 'A.txt'], card.path);
    fs.rmSync(path.join(card.path, 'folder'), { recursive: true });
    fs.symlinkSync('other', path.join(card.path, 'folder'));
    git(['add', '-A'], card.path);
    assert.equal(await committedBytesRefusal(card.path, { base: 'HEAD', tree: git(['write-tree'], card.path) }), null);
  });

  it('names the cause of a refusal and blames no filter for it', async () => {
    let base = git(['rev-parse', 'HEAD^{tree}'], card.path);
    let refusalOf = change => {
      change();
      let tree = git(['write-tree'], card.path);
      git(['read-tree', base], card.path);
      return committedBytesRefusal(card.path, { base: 'HEAD', tree });
    };
    let blob = git(['rev-parse', 'HEAD:a.txt'], card.path);
    fs.symlinkSync('a.txt', path.join(card.path, 'link'));
    for (let [change, expected] of [
      [() => git(['rm', '-q', '--cached', 'a.txt'], card.path), /a\.txt.*removes.*still on disk/],
      [() => git(['update-index', '--add', '--cacheinfo', `120000,${blob},link`], card.path), /link.*another target/],
      [() => git(['update-index', '--add', '--cacheinfo', `100644,${blob},gone.txt`], card.path), /gone\.txt.*not on disk/],
      [() => git(['update-index', '--add', '--cacheinfo', `100644,${blob},link`], card.path), /link.*another kind/],
      [() => git(['update-index', '--chmod=+x', 'a.txt'], card.path), /a\.txt.*executable/],
    ]) {
      let refusal = await refusalOf(change);
      assert.match(refusal, expected);
      assert.doesNotMatch(refusal, /filter/);
    }
  });

  it('refuses an executable bit that only the index holds', async () => {
    git(['config', 'core.fileMode', 'false'], card.path);
    git(['update-index', '--chmod=+x', 'a.txt'], card.path);
    let reviewed = await review(['a.txt']);
    assert.equal(reviewed.ok, false);
    assert.match(reviewed.reason, /executable/);
  });

  it('refuses a file with NUL bytes that a text rule changes', async () => {
    attributes(card.path, '*.png text');
    write(card.path, 'image.png', 'PNG\r\n\0data\r\n');
    await refuses(['image.png'], 'image.png');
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
