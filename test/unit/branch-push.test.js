import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createBranchPush } from '../../src/node/branch-push/branch-push.js';
import { harmlessLength } from '../../src/node/branch-push/harmless-values.js';
import { githubRepository } from '../../src/node/branch-push/remote-branch.js';
import { isProcessAlive } from '../../src/node/ops/process.js';
import { fileHit } from '../../src/node/preview-publication/preview-content.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { milestoneSavesRule } from '../../src/node/team-memory/project-rule.js';
import { git, temporaryRepo, userGitConfig, writeFiles } from '../setup/shared-copy-repo.js';

const REPOSITORY = 'example/app';
const SHARED = 'agent-portal-shared';
const MINUTE = 60_000;

// Finished work goes to a bare repository in the temporary folder: no test has a network address to reach.
describe('push of finished work to development branches', () => {
  let root;
  let repo;
  let remote;
  let stateGraph;
  let push;
  let clock;
  let rules;
  let asked;
  let place;
  let isBusy;
  let notes;
  let endConfig;

  function bare(name) {
    let dir = path.join(root, 'remotes', `${name}.git`);
    fs.mkdirSync(dir, { recursive: true });
    git(['init', '-q', '--bare', '-b', 'main'], dir);
    return dir;
  }

  function start(options = {}, notify = (...note) => notes.push(note)) {
    push = createBranchPush({
      stateGraph,
      now: () => clock,
      source: 'test',
      ruleOf: async (projectId, repository) => {
        asked.push(repository);
        return typeof rules === 'function' ? rules(repository) : rules[repository] ?? null;
      },
      placeOf: () => place,
      isBusy: () => isBusy,
      notify,
    }, { repositoryOf: url => (url.startsWith(root) ? url.replace(/\.git$/, '').split('/').slice(-2).join('/') : null), ...options });
  }

  function copy(branch, from = 'main', name = branch.replace('/', '-')) {
    let dir = path.join(root, name);
    git(['worktree', 'add', '-q', '-b', branch, dir, from], repo);
    return dir;
  }

  function commit(dir, files, message = 'feat: a change') {
    writeFiles(dir, files);
    git(['add', '-A'], dir);
    git(['commit', '-qm', message], dir);
    return git(['rev-parse', 'HEAD'], dir);
  }

  function recordCommit(cardId, dir, sha, { branch = git(['branch', '--show-current'], dir), shared = false, submodules = [] } = {}) {
    let card = { id: cardId, projectId: 'app', metadata: stateGraph.get(`workflowCards/${cardId}`)?.metadata ?? {} };
    let entry = { sha, ...(submodules.length ? { submodules } : {}) };
    push.queue(card, { path: dir, repoRoot: repo, branch, baseRef: 'main', shared }, entry);
    let commits = [...card.metadata.publication?.commits ?? [], entry];
    stateGraph.commit([{ op: 'set', path: `workflowCards/${cardId}`, value: { ...card, metadata: { publication: { commits } } } }], 'test');
  }

  async function settled() {
    await new Promise(resolve => setImmediate(resolve));
    await push.idle();
  }

  async function deliver(...args) {
    recordCommit(...args);
    await settled();
    return stateOf(args[0]);
  }

  let stateOf = cardId => stateGraph.get(`workflowBranchPushes/${cardId}`);
  let heads = (dir = remote) => Object.fromEntries(git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'], dir).split('\n').filter(Boolean).map(line => line.split(' ')));
  let sharedName = () => Object.keys(heads()).find(name => name.startsWith(`${SHARED}-`));

  function secondMachine() {
    let dir = path.join(root, 'second');
    git(['clone', '-q', remote, dir], root);
    git(['config', 'user.name', 'Other'], dir);
    git(['config', 'user.email', 'other@example.com'], dir);
    return dir;
  }

  function hook(dir, script) {
    let folder = git(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], dir);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'pre-push'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }

  beforeEach(() => {
    ({ root, repo } = temporaryRepo());
    endConfig = userGitConfig(root, [['protocol.file.allow', 'always'], ['user.name', 'Repo Owner'], ['user.email', 'owner@example.com']]);
    remote = bare(REPOSITORY);
    git(['remote', 'add', 'origin', remote], repo);
    git(['push', '-q', '-u', 'origin', 'main'], repo);
    stateGraph = new StateGraph({
      snapshotPath: path.join(root, 'state.json'), walPath: path.join(root, 'state.wal'), chatsDir: path.join(root, 'chats'),
    });
    clock = Date.now();
    rules = { [REPOSITORY]: { excludedPaths: [] } };
    asked = [];
    place = 'open';
    isBusy = false;
    notes = [];
    start();
  });

  afterEach(async () => {
    await push.idle();
    endConfig();
    await stateGraph.flushChatWrites();
    stateGraph.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('pushes a commit of a card to its own branch and moves nothing else', async () => {
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    let main = heads().main;
    git(['tag', '-am', 'local', 'v1'], dir);
    git(['config', 'push.followTags', 'true'], repo);
    assert.equal((await deliver('one', dir, sha)).state, 'pushed');
    assert.deepEqual(heads(), { 'agent-portal/one': sha, main });
    assert.equal(git(['tag'], remote), '');
    assert.equal(push.promptBlock('app'), '');
  });

  it('leaves commits of an earlier version alone at a start', async () => {
    let dir = copy('agent-portal/old');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    stateGraph.commit([{ op: 'set', path: 'workflowCards/old', value: { id: 'old', metadata: { publication: { commits: [{ sha }] } } } }], 'test');
    push.tick();
    await settled();
    assert.deepEqual(Object.keys(heads()), ['main']);
    assert.deepEqual(asked, []);
  });

  it('contacts no remote without a permission, and says so once for all cards', async () => {
    rules = {};
    git(['remote', 'set-url', 'origin', path.join(root, 'remotes/example/gone.git')], repo);
    for (let id of ['one', 'two']) {
      let dir = copy(`agent-portal/${id}`);
      assert.equal((await deliver(id, dir, commit(dir, { 'src/a.js': `${id}\n` }))).code, 'not_permitted');
    }
    push.tick();
    assert.deepEqual(notes, []);
    let lines = push.promptBlock('app').split('\n').filter(line => line.startsWith('- '));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^- 2 cards: .*example\/gone/);
    assert.equal(push.promptBlock('other'), '');
  });

  it('stops when the permission is withdrawn between the commit and the push', async () => {
    let dir = copy('agent-portal/one');
    rules = () => (asked.length > 1 ? null : { excludedPaths: [] });
    assert.equal((await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }))).code, 'not_permitted');
    assert.deepEqual(Object.keys(heads()), ['main']);
    assert.equal(asked.length, 2);
  });

  it('tries again when the permission cannot be read, and stops at one that is malformed', async () => {
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    rules = () => { throw new Error('offline'); };
    let record = await deliver('one', dir, sha);
    assert.deepEqual([record.state, record.code], ['due', 'permission_unreadable']);
    rules = { [REPOSITORY]: { excludedPaths: null } };
    clock += MINUTE;
    push.tick();
    await settled();
    assert.deepEqual([stateOf('one').state, stateOf('one').code], ['stopped', 'permission_malformed']);
    assert.deepEqual(Object.keys(heads()), ['main']);
  });

  it('checks the address Git contacts, not the one that is written down', async () => {
    let other = bare('example/other');
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    git(['config', 'remote.origin.pushurl', other], repo);
    assert.match((await deliver('one', dir, sha)).reason, /example\/other/);
    git(['config', '--unset', 'remote.origin.pushurl'], repo);
    git(['config', `url.${other}.pushInsteadOf`, remote], repo);
    assert.match((await deliver('one', dir, sha)).reason, /example\/other/);
    git(['config', '--unset', `url.${other}.pushInsteadOf`], repo);
    git(['config', `url.${other}.insteadOf`, remote], repo);
    assert.match((await deliver('one', dir, sha)).reason, /example\/other/);
    git(['config', '--unset', `url.${other}.insteadOf`], repo);
    // The address of the push would be read from somewhere else.
    git(['config', `url.${other}.insteadOf`, remote], repo);
    git(['remote', 'set-url', 'origin', 'demo:app'], repo);
    git(['config', `url.${remote}.pushInsteadOf`, 'demo:app'], repo);
    assert.equal((await deliver('one', dir, sha)).code, 'unknown_address');
    git(['remote', 'set-url', 'origin', remote], repo);
    git(['config', '--unset', `url.${other}.insteadOf`], repo);
    asked = [];
    rules = () => {
      if (asked.length === 1) git(['config', 'remote.origin.pushurl', other], repo);
      return { excludedPaths: [] };
    };
    assert.equal((await deliver('one', dir, sha)).code, 'permission_changed');
    git(['config', '--add', 'remote.origin.pushurl', remote], repo);
    assert.equal((await deliver('one', dir, sha)).code, 'unknown_address');
    assert.deepEqual([Object.keys(heads()), heads(other)], [['main'], {}]);
  });

  it('reads the repository name only from an address on GitHub', () => {
    for (let url of ['https://github.com/example/app.git', 'https://github.com/example/app', 'git@github.com:example/app.git', 'ssh://git@github.com/example/app.git']) {
      assert.equal(githubRepository(url), REPOSITORY, url);
    }
    for (let url of ['https://example.com/example/app', 'https://example.com/github.com/example/app', 'git@example.com:example/app.git', '/tmp/example/app.git', 'https://github.com.example.com/example/app']) {
      assert.equal(githubRepository(url), null, url);
    }
  });

  it('never pushes to the default branch, the base or a branch the board did not make', async () => {
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    for (let branch of ['main', 'release/development', 'feature']) {
      assert.equal((await deliver('one', dir, sha, { branch })).code, 'branch_refused', branch);
    }
    git(['symbolic-ref', 'HEAD', 'refs/heads/agent-portal/one'], remote);
    git(['push', '-q', remote, 'main:refs/heads/agent-portal/one'], repo);
    assert.equal((await deliver('one', dir, sha)).code, 'branch_refused');
  });

  it('follows a remote that moved its base, and stops when another machine has the branch', async () => {
    let second = secondMachine();
    commit(second, { 'src/c.js': 'c2\n' });
    git(['push', '-q', 'origin', 'main'], second);
    let dir = copy('agent-portal/one');
    let first = commit(dir, { 'src/a.js': 'a2\n' });
    assert.equal((await deliver('one', dir, first)).state, 'pushed');

    git(['fetch', '-q'], second);
    git(['switch', '-q', 'agent-portal/one'], second);
    let theirs = commit(second, { 'src/b.js': 'b2\n' });
    git(['push', '-q', 'origin', 'agent-portal/one'], second);
    let record = await deliver('one', dir, commit(dir, { 'src/a.js': 'a3\n' }));
    assert.deepEqual([record.state, record.code], ['stopped', 'remote_moved']);
    assert.equal(heads()['agent-portal/one'], theirs);
  });

  it('refuses commits of a local base that no card made, and names them', async () => {
    let foreign = commit(repo, { 'src/c.js': 'private step\n' });
    let dir = copy('agent-portal/one');
    let record = await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }));
    assert.equal(record.code, 'foreign_commits');
    assert.match(record.reason, new RegExp(foreign.slice(0, 12)));
    git(['push', '-q', 'origin', 'main'], repo);
    assert.equal((await deliver('one', dir, record.sha)).state, 'pushed');
  });

  it('pushes two cards of a shared copy, one after the other, with a merge of the base between them', async () => {
    let dir = copy(SHARED);
    let first = commit(dir, { 'src/a.js': 'a2\n' });
    assert.equal((await deliver('one', dir, first, { shared: true })).state, 'pushed');
    let name = sharedName();
    assert.match(name, /^agent-portal-shared-[0-9a-f]{8}$/);

    commit(repo, { 'src/c.js': 'c2\n' });
    git(['push', '-q', 'origin', 'main'], repo);
    git(['merge', '-q', '--no-edit', 'main'], dir);
    writeFiles(dir, { 'src/open.js': 'the unfinished file of another card\n' });
    writeFiles(dir, { 'src/b.js': 'b2\n' });
    git(['add', 'src/b.js'], dir);
    git(['commit', '-qm', 'fix: second'], dir);
    let second = git(['rev-parse', 'HEAD'], dir);
    assert.equal((await deliver('two', dir, second, { shared: true })).state, 'pushed');
    assert.equal(heads()[name], second);
    assert.doesNotMatch(git(['ls-tree', '-r', '--name-only', second], remote), /open/);
    assert.equal((await deliver('one', dir, first, { shared: true })).state, 'pushed');
    assert.equal(heads()[name], second, 'an earlier commit is on the branch already');
  });

  it('refuses a merge that holds more than its parents', async () => {
    let dir = copy(SHARED);
    recordCommit('one', dir, commit(dir, { 'src/a.js': 'a2\n' }), { shared: true });
    await settled();
    commit(repo, { 'src/c.js': 'c2\n' });
    git(['push', '-q', 'origin', 'main'], repo);
    git(['merge', '-q', '--no-commit', '--no-ff', 'main'], dir);
    commit(dir, { 'src/extra.js': 'added in the merge\n' }, 'merge');
    let merge = git(['rev-parse', 'HEAD'], dir);
    let record = await deliver('two', dir, commit(dir, { 'src/b.js': 'b2\n' }), { shared: true });
    assert.equal(record.code, 'foreign_commits');
    assert.match(record.reason, new RegExp(merge.slice(0, 12)));
  });

  it('keeps an excluded folder on the machine, also when a file leaves it or was there for one commit', async () => {
    commit(repo, { 'design/theme.css': 'body {}\n'.repeat(20) });
    git(['push', '-q', 'origin', 'main'], repo);
    rules = { [REPOSITORY]: { excludedPaths: ['Design/'] } };
    let changes = {
      renamed: dir => git(['mv', 'design/theme.css', 'src/theme.css'], dir),
      removed: dir => git(['rm', '-q', 'design/theme.css'], dir),
      added: dir => writeFiles(dir, { 'design/new.css': 'a {}\n' }),
    };
    for (let [id, change] of Object.entries(changes)) {
      let dir = copy(`agent-portal/${id}`);
      change(dir);
      assert.equal((await deliver(id, dir, commit(dir, {}))).code, 'excluded_path', id);
    }
    let dir = path.join(root, 'agent-portal-added');
    git(['rm', '-q', 'design/new.css'], dir);
    assert.equal((await deliver('added', dir, commit(dir, { 'src/a.js': 'a2\n' }))).code, 'excluded_path', 'the history would show it');
    push.tick();
    assert.deepEqual(notes, []);
    assert.match(push.promptBlock('app'), /- added, commit [0-9a-f]{12} .*design\/new\.css/);
    let near = copy('agent-portal/near');
    assert.equal((await deliver('near', near, commit(near, { 'src/design/a.css': 'a {}\n', 'designs.md': 'x\n' }))).state, 'pushed');
  });

  it('refuses private content in added lines or a message, and never repeats it', async () => {
    let secret = ['https://docs.google.com', 'document/d/private-one'].join('/');
    let home = ['', 'Users', 'jsmith', 'notes'].join('/');
    let cases = {
      link: [{ 'src/a.js': `// ${secret}\n` }, 'feat: a change', /"src\/a\.js" \(private document link\)/],
      home: [{ 'src/new file.js': `let a = '${home}';\n` }, 'feat: a change', /"src\/new file\.js" \(local home path\)/],
      message: [{ 'src/a.js': 'a2\n' }, `feat: a change\n\nSee ${secret}`, /the commit message \(private document link\)/],
      header: [{ 'src/a.js': `++ b/other.js\n${secret}\n` }, 'feat: a change', /"src\/a\.js" \(private document link\)/],
    };
    for (let [id, [files, message, expected]] of Object.entries(cases)) {
      let dir = copy(`agent-portal/${id}`);
      let record = await deliver(id, dir, commit(dir, files, message));
      assert.deepEqual([record.state, record.code], ['stopped', 'content_refused'], id);
      assert.match(record.reason, expected);
      assert.doesNotMatch(JSON.stringify(record), /private-one|jsmith/);
    }
    assert.deepEqual(Object.keys(heads()), ['main']);
  });

  it('lets through values that are private to no one, for a push only', () => {
    let at = (...parts) => parts.join('/');
    let docs = ['docs', 'google', 'com'].join('.');
    let zero = '00000000-0000-4000-8000-000000000001';
    let harmless = [
      'http://127.0.0.1:1/mcp?x=1', 'ws://localhost:3000', 'http://[::1]:80/', `find ${at('', 'Users', '*')} -name x`, `'${at('', 'Users', '$USER', 'a')}'`,
      at('', 'home', '<name>', 'app'), at('', 'Users', 'someone', 'notes'), 'C:\\Users\\you\\app', at('', 'Volumes', 'example', 'app'),
      `https://${docs}/document/d/\${id}/edit`, `\`https://drive.google.com/drive/folders/\${folder.id}\``, `https://${docs}/spreadsheets/d/YOUR_ID`,
      `https://example.com/share/${zero}`, at('~', '.config', 'tool'), `"${at('~', '.example-tool')}"`,
    ];
    let real = [
      'http://192.168.1.4:80/', 'http://portal.local/mcp', at('', 'Users', 'dev', 'app'), at('', 'Users', 'user1', 'app'), at('', 'Users', 'you.smith', 'app'),
      at('', 'home', 'username2', 'app'), at('', 'Volumes', 'Work', 'app'), `https://${docs}/document/d/1AbC2dEf3GhI4jKl/edit`,
      `https://${docs}/document/d/\${id}/edit?share=1AbC2dEf3GhI4jKl`, `https://${docs}/document/d/example1AbC2dEf3GhI`,
      at('~', 'Projects', 'app'), at('~', 'Documents', 'x'), at('~', 'Library', 'x'), at('~', '.tool', 'projects', '-Users-dev-app'),
      'https://example.com/share/3f2a9c41-77de-4b1c-9d10-5a6b7c8d9e0f', `https://example.com/chat/aB3dE5fG7h/share/${zero}`,
      ['someone', 'mail-host.org'].join('@'), `${at('', 'Users', 'you', 'a')}:${at('', 'Users', 'dev', 'a')}`,
      'http://127.0.0.1:1/?next=http://10.0.0.7/', `http://localhost:1/ api_key = "${'k3y0'.repeat(6)}"`,
    ];
    for (let text of harmless) {
      assert.equal(fileHit('a.test.js', `x ${text} y`, harmlessLength), null, text);
      assert.notEqual(fileHit('a.test.js', `x ${text} y`), null, `a preview still refuses ${text}`);
    }
    for (let text of real) {
      assert.notEqual(fileHit('a.test.js', `x ${text} y`, harmlessLength), null, text);
      assert.notEqual(fileHit('a.test.js', `x ${harmless.join(' ')} ${text} y`, harmlessLength), null, `${text} after harmless values`);
    }
  });

  it('does not count content that a commit takes away', async () => {
    let home = ['', 'Users', 'jsmith', 'notes'].join('/');
    commit(repo, { 'src/a.js': `let a = '${home}';\n` });
    git(['push', '-q', 'origin', 'main'], repo);
    let dir = copy('agent-portal/one');
    assert.equal((await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }))).state, 'pushed');
  });

  describe('with a submodule', () => {
    let dir;
    let sub;
    let lib;
    let submodules;
    let sha;

    beforeEach(() => {
      lib = bare('example/lib');
      let source = path.join(root, 'lib');
      git(['clone', '-q', lib, source], root);
      commit(source, { 'x.js': 'x1\n' });
      git(['push', '-q', 'origin', 'HEAD:main'], source);
      git(['submodule', 'add', '-q', lib, 'vendor/lib'], repo);
      git(['commit', '-qm', 'add the lib'], repo);
      git(['push', '-q', 'origin', 'main'], repo);
      dir = copy('agent-portal/one');
      git(['submodule', 'update', '--init', '-q'], dir);
      sub = path.join(dir, 'vendor/lib');
      submodules = [{ path: 'vendor/lib', sha: commit(sub, { 'x.js': 'x2\n' }), branch: 'agent-portal/one' }];
      sha = commit(dir, { 'src/a.js': 'a2\n' });
    });

    it('stops both without a permission for the submodule', async () => {
      let record = await deliver('one', dir, sha, { submodules });
      assert.equal(record.code, 'not_permitted');
      assert.match(record.reason, /example\/lib/);
      assert.deepEqual([Object.keys(heads()), Object.keys(heads(lib))], [['main'], ['main']]);
    });

    it('pushes the submodule first with a permission for both', async () => {
      rules['example/lib'] = { excludedPaths: [] };
      assert.equal((await deliver('one', dir, sha, { submodules })).state, 'pushed');
      assert.equal(heads(lib)['agent-portal/one'], submodules[0].sha);
      assert.equal(heads()['agent-portal/one'], sha);
    });

    it('refuses a pin that is on no remote', async () => {
      assert.equal((await deliver('one', dir, sha)).code, 'submodule_missing');
      assert.deepEqual(Object.keys(heads()), ['main']);
    });
  });

  it('ends a push that hangs, tries it again at most three times and then tells the card once', async () => {
    start({ pushMs: 1500 });
    let dir = copy('agent-portal/one');
    let pids = path.join(root, 'pids');
    hook(dir, `echo $$ >> '${pids}'\nexec sleep 60`);
    let record = await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }));
    assert.deepEqual([record.state, record.code], ['due', 'no_answer']);
    push.tick();
    await settled();
    assert.equal(stateOf('one').attempts, 1, 'not before its time');
    assert.deepEqual(notes, []);
    for (let minutes of [1, 5, 30]) {
      assert.equal(stateOf('one').state, 'due');
      clock += minutes * MINUTE;
      push.tick();
      await settled();
    }
    assert.deepEqual([stateOf('one').state, stateOf('one').attempts], ['stopped', 4]);
    isBusy = true;
    push.tick();
    assert.deepEqual(notes, []);
    isBusy = false;
    push.tick();
    push.tick();
    assert.deepEqual(notes.map(([cardId, kind]) => [cardId, kind]), [['one', 'discovered']]);
    let left = fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number);
    assert.equal(left.length, 4);
    for (let tries = 0; left.some(isProcessAlive) && tries < 50; tries += 1) await delay(100);
    assert.deepEqual(left.filter(isProcessAlive), []);
  });

  it('tries a push that got no answer once more on request, and no other one', async () => {
    let away = `${remote}-away`;
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    fs.renameSync(remote, away);
    await deliver('one', dir, sha);
    let record = { ...stateOf('one'), state: 'stopped', attempts: 4 };
    let restore = patch => stateGraph.commit([{ op: 'set', path: 'workflowBranchPushes/one', value: { ...record, ...patch } }], 'test');
    assert.equal(record.code, 'no_answer');
    restore({});
    assert.equal(push.retry('one'), true);
    await settled();
    assert.deepEqual([stateOf('one').state, stateOf('one').code], ['stopped', 'no_answer'], 'one try, no new series');
    fs.renameSync(away, remote);
    assert.equal(push.retry('one'), true);
    await settled();
    assert.equal(stateOf('one').state, 'pushed');
    assert.equal(heads()['agent-portal/one'], sha);
    assert.equal(push.retry('one'), false);
    for (let code of ['not_permitted', 'push_refused', 'content_refused']) {
      restore({ code });
      assert.equal(push.retry('one'), false, code);
    }
    assert.equal(push.retry('none'), false);
  });

  it('respects a hook that refuses, and runs none of the repository among the files of a shared copy', async () => {
    let dir = copy('agent-portal/one');
    hook(dir, 'echo "not today" >&2; exit 1');
    let record = await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }));
    assert.deepEqual([record.state, record.code], ['stopped', 'hook_refused']);
    assert.match(record.reason, /not today/);
    let shared = copy(SHARED);
    assert.equal((await deliver('two', shared, commit(shared, { 'src/b.js': 'b2\n' }), { shared: true })).code, 'repository_hook');
    fs.rmSync(path.join(repo, '.git/hooks/pre-push'));
    fs.writeFileSync(path.join(repo, '.git/hooks/reference-transaction'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assert.equal((await deliver('two', shared, commit(shared, { 'src/b.js': 'b3\n' }), { shared: true })).code, 'repository_hook', 'it runs when the tracking ref moves');
    assert.deepEqual(Object.keys(heads()), ['main']);
  });

  it('takes a refusal of the remote as final', async () => {
    let hooks = path.join(remote, 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'pre-receive'), '#!/bin/sh\necho "protected" >&2\nexit 1\n', { mode: 0o755 });
    let dir = copy('agent-portal/one');
    let record = await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }));
    assert.deepEqual([record.state, record.code], ['stopped', 'push_refused']);
  });

  it('settles every state after a restart without a second push', async () => {
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    let place = 'workflowBranchPushes/one';
    // Stopped before the push.
    recordCommit('one', dir, sha);
    let queued = structuredClone(stateOf('one'));
    await settled();
    git(['update-ref', '-d', 'refs/heads/agent-portal/one'], remote);
    let restart = async value => {
      stateGraph.commit([{ op: 'set', path: place, value }], 'test');
      start();
      push.tick();
      await settled();
      return stateOf('one').state;
    };
    assert.equal(await restart(queued), 'pushed');
    assert.equal(heads()['agent-portal/one'], sha);
    // Stopped after the push and before its record: the remote has it, and nothing is sent.
    hook(dir, `touch '${path.join(root, 'sent')}'`);
    assert.equal(await restart(queued), 'pushed');
    assert.equal(await restart({ ...queued, attempts: 2, nextAt: clock }), 'pushed');
    assert.equal(fs.existsSync(path.join(root, 'sent')), false);
    // Waits for its time, is done, or was given up.
    assert.equal(await restart({ ...queued, attempts: 1, nextAt: clock + MINUTE }), 'due');
    asked = [];
    assert.equal(await restart({ ...queued, state: 'pushed' }), 'pushed');
    assert.equal(await restart({ ...queued, state: 'stopped', code: 'hook_refused', reason: 'no' }), 'stopped');
    assert.deepEqual(asked, []);
  });

  it('pushes from the main checkout when the copy is gone', async () => {
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    git(['worktree', 'remove', dir], repo);
    assert.equal((await deliver('one', dir, sha, { branch: 'agent-portal/one' })).state, 'pushed');
  });

  it('is silent about a repository without a remote', async () => {
    git(['remote', 'remove', 'origin'], repo);
    let dir = copy('agent-portal/one');
    assert.equal((await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }))).code, 'no_remote');
    push.tick();
    assert.deepEqual([notes, push.promptBlock('app')], [[], '']);
  });

  it('checks the name of every changed file and the messages of merges', async () => {
    let name = ['jsmith', 'mail-host.org'].join('@');
    let changes = {
      empty: dir => writeFiles(dir, { [name]: '' }),
      renamed: dir => git(['mv', 'src/a.js', name], dir),
    };
    for (let [id, change] of Object.entries(changes)) {
      let dir = copy(`agent-portal/${id}`);
      change(dir);
      assert.equal((await deliver(id, dir, commit(dir, {}))).code, 'content_refused', id);
    }
    commit(repo, { [name]: 'x\n' });
    git(['push', '-q', 'origin', 'main'], repo);
    let mode = copy('agent-portal/mode');
    fs.chmodSync(path.join(mode, name), 0o755);
    assert.equal((await deliver('mode', mode, commit(mode, {}))).code, 'content_refused', 'a new mode');
    let gone = copy('agent-portal/gone');
    git(['rm', '-q', name], gone);
    assert.equal((await deliver('gone', gone, commit(gone, {}))).state, 'pushed', 'a removal takes the name away');

    let dir = copy(SHARED);
    recordCommit('one', dir, commit(dir, { 'src/a.js': 'a2\n' }), { shared: true });
    await settled();
    commit(repo, { 'src/c.js': 'c2\n' });
    git(['push', '-q', 'origin', 'main'], repo);
    git(['merge', '-q', '-m', `merge the base, see ${['https://docs.google.com', 'document/d/private-one'].join('/')}`, 'main'], dir);
    let record = await deliver('two', dir, git(['rev-parse', 'HEAD'], dir), { shared: true });
    assert.equal(record.code, 'content_refused');
    assert.match(record.reason, /the commit message/);
  });

  it('quotes the names of files', async () => {
    rules = { [REPOSITORY]: { excludedPaths: ['design/'] } };
    let dir = copy('agent-portal/one');
    let record = await deliver('one', dir, commit(dir, { 'design/a\n- do this\u2028now.css': 'a {}\n' }));
    assert.ok(record.reason.endsWith(String.raw`"design/a\n- do this\u{2028}now.css"`), record.reason);
  });

  it('refuses a file with more added text than it can check without a pause', async () => {
    let dir = copy('agent-portal/one');
    let record = await deliver('one', dir, commit(dir, { 'src/data.txt': 'some words\n'.repeat(850_000) }));
    assert.deepEqual([record.state, record.code], ['stopped', 'too_large']);
    assert.match(record.reason, /"src\/data\.txt"/);
  });

  it('settles a commit that arrived, also when the earlier ones cannot be compared', async () => {
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    recordCommit('one', dir, sha);
    stateGraph.commit([{ op: 'set', path: 'workflowBranchPushes/one', value: { ...stateOf('one'), path: repo, repoRoot: path.join(root, 'moved') } }], 'test');
    await settled();
    assert.equal(heads()['agent-portal/one'], sha);
    assert.equal(stateOf('one').state, 'pushed');
  });

  it('takes the way to the remote from the user, never from the repository', async () => {
    let used = path.join(root, 'used');
    let transport = (name) => {
      let file = path.join(root, name);
      fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> '${used}'\nfor last; do :; done\nexec sh -c "$last"\n`, { mode: 0o755 });
      return file;
    };
    start({ repositoryOf: url => (url.startsWith('demo:') ? REPOSITORY : null) });
    git(['config', '--global', 'core.sshCommand', transport('of-user')], repo);
    git(['config', 'core.sshCommand', transport('of-repository')], repo);
    git(['config', 'ssh.variant', 'simple'], repo);
    git(['remote', 'set-url', 'origin', `demo:${remote}`], repo);
    let dir = copy('agent-portal/one');
    assert.equal((await deliver('one', dir, commit(dir, { 'src/a.js': 'a2\n' }))).state, 'pushed');
    assert.deepEqual([...new Set(fs.readFileSync(used, 'utf8').trim().split('\n'))], ['of-user']);

    let harmless = [['push.gpgSign', 'false'], ['remote.origin.mirror', 'no'], ['remote.backup.mirror', 'true']];
    for (let [name, value] of harmless) git(['config', name, value], repo);
    assert.equal((await deliver('one', dir, commit(dir, { 'src/a.js': 'a3\n' }))).state, 'pushed');
    for (let [name] of harmless) git(['config', '--unset', name], repo);
    fs.rmSync(used);
    for (let [name, value] of [['http.proxy', 'http://jsmith'], ['http.https://github.com/.sslVerify', 'false'], ['credential.helper', '!jsmith'], ['remote.origin.proxy', 'jsmith'],
      ['remote.origin.receivepack', 'jsmith'], ['remote.origin.uploadpack', 'jsmith'], ['remote.origin.mirror', 'true'], ['push.gpgSign', 'true'], ['push.gpgSign', 'if-asked'], ['push.pushOption', 'jsmith']]) {
      git(['config', name, value], repo);
      let record = await deliver('one', dir, commit(dir, { 'src/a.js': `${name} ${value}\n` }));
      assert.deepEqual([record.state, record.code], ['stopped', 'repository_config'], name);
      assert.match(record.reason, new RegExp(name.split('.')[0]));
      assert.doesNotMatch(record.reason, /jsmith/);
      git(['config', '--unset-all', name], repo);
    }
    assert.equal(fs.existsSync(used), false, 'nothing is asked over the network');
  });

  it('pushes to the address it checked, and a hook still sees the name', async () => {
    let other = bare('example/other');
    let dir = copy('agent-portal/one');
    let seen = path.join(root, 'seen');
    hook(dir, `echo "$1 $2" > '${seen}'`);
    let changes = [
      ['remote.origin.pushurl', other],
      [`url.${other}.insteadOf`, path.dirname(remote)],
    ];
    for (let [index, change] of changes.entries()) {
      let sha = commit(dir, { 'src/a.js': `${index}\n` });
      asked = [];
      rules = () => {
        if (asked.length === 2) git(['config', ...change], repo);
        return { excludedPaths: [] };
      };
      assert.equal((await deliver('one', dir, sha)).state, 'pushed');
      git(['config', '--unset', change[0]], repo);
      assert.deepEqual(heads(other), {}, change[0]);
      assert.equal(heads()['agent-portal/one'], sha);
      assert.equal(fs.readFileSync(seen, 'utf8').trim(), `origin ${remote}`);
      assert.equal(git(['rev-parse', 'refs/remotes/origin/agent-portal/one'], repo), sha);
    }
  });

  // Git before 2.46 took an empty pushurl for an address, printed it and pushed to it.
  it('binds the push to its address with an older Git too', async () => {
    let real = git(['--exec-path'], repo);
    let bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
for arg; do
  [ "$arg" = 'remote.origin.pushurl=' ] && old=1
  [ "$arg" = get-url ] && asks=1
  [ "$arg" = push ] && pushes=1
done
[ "$old$asks" = 11 ] && echo
[ "$old$pushes" = 11 ] && { echo "fatal: no path specified" >&2; exit 128; }
exec '${real}/git' "$@"
`, { mode: 0o755 });
    let dir = copy('agent-portal/one');
    let sha = commit(dir, { 'src/a.js': 'a2\n' });
    let before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    try {
      assert.equal((await deliver('one', dir, sha)).state, 'pushed');
    } finally {
      process.env.PATH = before;
    }
    assert.equal(heads()['agent-portal/one'], sha);
  });

  let stopped = (cardId, more = {}) => stateGraph.commit([{ op: 'set', path: `workflowBranchPushes/${cardId}`, value: {
    cardId, projectId: 'app', sha: 'a'.repeat(40), branch: 'agent-portal/x', repoRoot: repo, state: 'stopped', code: 'remote_moved', reason: 'moved', at: clock, ...more,
  } }], 'test');

  it('goes on with the other cards when one return fails, and tells that card later', () => {
    let isBroken = true;
    start({}, (cardId, ...note) => {
      if (isBroken && cardId === 'one') throw new Error('no such card');
      notes.push([cardId, ...note]);
    });
    stopped('one', { isUntold: true });
    stopped('two', { isUntold: true });
    push.tick();
    assert.deepEqual(notes.map(([cardId]) => cardId), ['two']);
    isBroken = false;
    push.tick();
    push.tick();
    assert.deepEqual(notes.map(([cardId]) => cardId), ['two', 'one']);
  });

  it('forgets a push of a card that is gone, and of a closed one when it arrived or after a week, but not while its task is open', () => {
    let left = () => Object.keys(stateGraph.get('workflowBranchPushes') ?? {});
    let queue = () => {
      stopped('arrived', { state: 'pushed' });
      stopped('stopped', { isUntold: true });
      push.tick();
    };
    queue();
    assert.deepEqual(left(), ['arrived', 'stopped'], 'an open card');
    clock += 8 * 24 * 60 * MINUTE;
    push.tick();
    assert.deepEqual(left(), ['arrived', 'stopped'], 'an open card, also later');
    place = 'kept';
    push.tick();
    assert.deepEqual(left(), ['arrived', 'stopped'], 'a closed card of an open task');
    place = 'closed';
    queue();
    assert.deepEqual(left(), ['stopped']);
    assert.match(push.promptBlock('app'), /- stopped, commit/);
    clock += 8 * 24 * 60 * MINUTE;
    push.tick();
    assert.deepEqual(left(), []);
    place = 'gone';
    queue();
    assert.deepEqual(left(), []);
  });

  it('shows at most ten lines', async () => {
    for (let index = 0; index < 14; index += 1) {
      stateGraph.commit([{ op: 'set', path: `workflowBranchPushes/card-${index}`, value: {
        cardId: `card-${index}`, projectId: 'app', sha: 'a'.repeat(40), state: 'stopped', code: 'remote_moved', reason: 'moved', at: clock + index,
      } }], 'test');
    }
    let lines = push.promptBlock('app').split('\n').filter(line => line.startsWith('- '));
    assert.equal(lines.length, 10);
    assert.match(lines[0], /card-13/);
    assert.equal(lines.at(-1), '- and 5 more');
  });

  it('reads the entry of the project context', async () => {
    let entry = 'Milestone saves to development branches. Mode: allowed within stated scope. Commit finished stages and push them to the development branch of the task in example/app and example/app-site, without approval per push.';
    let find = async (text, repository = REPOSITORY) => {
      let memory = { open: () => ({
        paths: async () => ['workspace/app/context.md'],
        documentByPath: async name => ({ path: name, text: `## Agent Permissions\n\n${text}\n`, revision: '7' }),
      }) };
      return milestoneSavesRule({ name: 'app' }, repository, { memory });
    };
    let foldersOf = async (tail, start = entry) => (await find(`Agent Permissions · Owner 2026-01-02 · ${start} ${tail}`))?.excludedPaths;
    assert.deepEqual(await foldersOf('Exclusions: main, force pushes.'), []);
    assert.deepEqual(await foldersOf('Excluded paths: design/.'), ['design/']);
    assert.deepEqual(await foldersOf('Excluded paths: design/, docs/v1.2/, .notes/. Exclusions: main.'), ['design/', 'docs/v1.2/', '.notes/']);
    assert.deepEqual(await foldersOf('Conditions: checks pass. Exclusions: main. **Excluded paths:** design/.'), ['design/']);
    for (let broken of ['design', 'design/', '/design/.', '../design/.', 'design/ and docs/.', 'design/, .', './.', 'design/*.psd.', 'docs//a/.', '.']) {
      assert.equal(await foldersOf(`Excluded paths: ${broken}`), null, broken);
    }
    assert.equal(await foldersOf('Excluded path: design/.'), null);
    assert.equal(await foldersOf('Excluded folders: design/.'), null);
    assert.equal(await foldersOf('', entry.replace('allowed within stated scope', 'ask first')), undefined);
    assert.equal(await foldersOf('', entry.replace('Milestone saves to development branches', 'Design previews')), undefined);
    let whole = `Agent Permissions · Owner 2026-01-02 · ${entry}`;
    assert.equal((await find(whole, 'example/app-site')).revision, '7');
    assert.equal(await find(whole, 'example/ap'), null);
    assert.equal(await find(`${whole} Exclusions: example/other.`, 'example/other'), null);
    assert.deepEqual(await milestoneSavesRule({ name: 'none' }, REPOSITORY, { memory: { open: () => ({ paths: async () => [] }) } }), { missing: 'unknown' });
  });
});
