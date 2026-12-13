import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  listWorkingChanges,
  normalizeChangePath,
  parseNameStatus,
  parseNumstat,
  readWorkingChangeDiff,
  resolveProjectDir,
  truncatePatch,
} from '../../src/node/git-working-changes.js';
import { createGitChangesRoutes } from '../../src/node/server/routes/git-changes-routes.js';
import {
  ORCHESTRATOR_META_TOOLS,
  handlePortalOrchestratorTool,
} from '../../src/node/proxy/portal-orchestrator-tools.js';

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
  });
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

// The base commit is built with plumbing so no commit hooks of the developer's machine are involved.
function commitAll(root, message) {
  git(root, 'add', '-A');
  let tree = git(root, 'write-tree').trim();
  let commit = git(root, 'commit-tree', tree, '-m', message).trim();
  git(root, 'update-ref', 'HEAD', commit);
}

function makeRepo() {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-git-changes-'));
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'app/src/main.js', 'let a = 1;\nlet b = 2;\nlet c = 3;\n');
  write(root, 'app/README.md', '# App\n');
  write(root, 'app/old-name.js', 'export const value = 42;\nexport const other = 7;\n');
  write(root, 'app/remove-me.txt', 'one\ntwo\n');
  write(root, 'app/logo.bin', Buffer.from([0, 1, 2, 3]));
  write(root, 'outside.txt', 'outside\n');
  commitAll(root, 'base');

  write(root, 'app/README.md', '# App\n\nStaged line\n');
  git(root, 'add', 'app/README.md');
  git(root, 'mv', 'app/old-name.js', 'app/new-name.js');
  write(root, 'app/src/main.js', 'let a = 1;\nlet b = 20;\nlet c = 3;\nlet d = 4;\n');
  fs.rmSync(path.join(root, 'app/remove-me.txt'));
  write(root, 'app/logo.bin', Buffer.from([0, 9, 9, 9, 9]));
  write(root, 'app/notes/todo.md', 'first\nsecond\n');
  write(root, 'outside.txt', 'changed outside the project folder\n');
  return root;
}

function byPath(files) {
  return Object.fromEntries(files.map((file) => [
    file.path,
    file,
  ]));
}

function makeReq(url) {
  let req = new EventEmitter();
  req.method = 'GET';
  req.url = url;
  return req;
}

function makeRes() {
  return {
    status: null,
    body: '',
    writeHead(status) {
      this.status = status;
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

describe('git working changes parsing', () => {
  it('parses name-status records with renames', () => {
    let entries = parseNameStatus('M\0a.js\0R087\0old.js\0new.js\0D\0gone.txt\0');
    assert.deepEqual(entries, [
      {
        path: 'a.js',
        oldPath: null,
        status: 'modified',
      },
      {
        path: 'new.js',
        oldPath: 'old.js',
        status: 'renamed',
      },
      {
        path: 'gone.txt',
        oldPath: null,
        status: 'deleted',
      },
    ]);
  });

  it('parses numstat records with renames and binary files', () => {
    let stats = parseNumstat('3\t1\ta.js\x001\t1\t\0old.js\0new.js\0-\t-\tlogo.png\0');
    assert.deepEqual(stats.get('a.js'), {
      additions: 3,
      deletions: 1,
      binary: false,
    });
    assert.deepEqual(stats.get('new.js'), {
      additions: 1,
      deletions: 1,
      binary: false,
    });
    assert.equal(stats.get('logo.png').binary, true);
    assert.equal(stats.has('old.js'), false);
  });

  it('cuts long patches at a line boundary', () => {
    let patch = Array.from({ length: 10 }, (_, index) => `line ${index}`).join('\n') + '\n';
    let limited = truncatePatch(patch, { maxLines: 4 });
    assert.equal(limited.truncated, true);
    assert.equal(limited.totalLines, 10);
    assert.equal(limited.shownLines, 4);
    assert.equal(limited.patch, 'line 0\nline 1\nline 2\nline 3\n');
    assert.equal(truncatePatch(patch).truncated, false);
    assert.equal(truncatePatch('').totalLines, 0);
  });

  it('rejects paths outside the project folder', () => {
    assert.equal(normalizeChangePath('src/../src/a.js'), 'src/a.js');
    for (let bad of [
      '',
      '../secret',
      'src/../../secret',
      '/etc/passwd',
    ]) {
      assert.throws(() => normalizeChangePath(bad));
    }
  });

  it('resolves registered projects by id only', () => {
    let stateGraph = {
      getProjectHistory: () => [
        {
          id: 'p1',
          path: '/work/p1',
        },
      ],
    };
    assert.equal(resolveProjectDir('p1', {
      stateGraph,
      projectRoot: '/portal',
    }), '/work/p1');
    assert.equal(resolveProjectDir(null, {
      stateGraph,
      projectRoot: '/portal',
    }), '/portal');
    assert.throws(() => resolveProjectDir('missing', {
      stateGraph,
      projectRoot: '/portal',
    }), /Unknown project/);
  });
});

describe('git working changes on a real repository', () => {
  let repo;
  let projectDir;

  before(() => {
    repo = makeRepo();
    projectDir = path.join(repo, 'app');
  });

  after(() => {
    fs.rmSync(repo, {
      recursive: true,
      force: true,
    });
  });

  it('lists staged, unstaged and untracked changes relative to the project folder', async () => {
    let result = await listWorkingChanges(projectDir);
    assert.equal(result.repository, true);
    assert.equal(result.repositoryName, path.basename(fs.realpathSync(repo)));
    assert.equal(result.repositoryPrefix, 'app');
    assert.equal(result.branch, 'main');
    assert.ok(result.head);

    let staged = byPath(result.staged);
    assert.deepEqual(Object.keys(staged).sort(), [
      'README.md',
      'new-name.js',
    ]);
    assert.equal(staged['README.md'].status, 'modified');
    assert.equal(staged['README.md'].additions, 2);
    assert.equal(staged['new-name.js'].status, 'renamed');
    assert.equal(staged['new-name.js'].oldPath, 'old-name.js');

    let unstaged = byPath(result.unstaged);
    assert.deepEqual(Object.keys(unstaged).sort(), [
      'logo.bin',
      'notes/todo.md',
      'remove-me.txt',
      'src/main.js',
    ]);
    assert.equal(unstaged['src/main.js'].additions, 2);
    assert.equal(unstaged['src/main.js'].deletions, 1);
    assert.equal(unstaged['remove-me.txt'].status, 'deleted');
    assert.equal(unstaged['remove-me.txt'].deletions, 2);
    assert.equal(unstaged['logo.bin'].binary, true);
    assert.equal(unstaged['notes/todo.md'].status, 'untracked');
    assert.equal(unstaged['notes/todo.md'].area, 'untracked');
    assert.equal(unstaged['notes/todo.md'].additions, 2);
    assert.equal(result.totals.files, 6);
    assert.equal(result.truncated, false);
  });

  it('caps the file list', async () => {
    let result = await listWorkingChanges(projectDir, { maxFiles: 3 });
    assert.equal(result.truncated, true);
    assert.equal(result.staged.length + result.unstaged.length, 3);
  });

  it('reads one file diff per area', async () => {
    let unstaged = await readWorkingChangeDiff(projectDir, {
      path: 'src/main.js',
      area: 'unstaged',
    });
    assert.match(unstaged.patch, /^-let b = 2;$/m);
    assert.match(unstaged.patch, /^\+let b = 20;$/m);
    assert.equal(unstaged.binary, false);

    let renamed = await readWorkingChangeDiff(projectDir, {
      path: 'new-name.js',
      oldPath: 'old-name.js',
      area: 'staged',
    });
    assert.match(renamed.patch, /^rename from old-name\.js$/m);

    let untracked = await readWorkingChangeDiff(projectDir, {
      path: 'notes/todo.md',
      area: 'untracked',
    });
    assert.match(untracked.patch, /^\+second$/m);

    let binary = await readWorkingChangeDiff(projectDir, {
      path: 'logo.bin',
      area: 'unstaged',
    });
    assert.equal(binary.binary, true);

    let truncated = await readWorkingChangeDiff(projectDir, {
      path: 'src/main.js',
      area: 'unstaged',
      maxLines: 3,
    });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.shownLines, 3);
  });

  it('refuses untracked reads of files that are not untracked changes', async () => {
    await assert.rejects(readWorkingChangeDiff(projectDir, {
      path: 'src/main.js',
      area: 'untracked',
    }), /Not an untracked file/);
    await assert.rejects(readWorkingChangeDiff(projectDir, {
      path: '../outside.txt',
      area: 'untracked',
    }), /Invalid path/);
    await assert.rejects(readWorkingChangeDiff(projectDir, {
      path: 'src/main.js',
      area: 'everything',
    }), /Invalid area/);
  });

  it('reports a clean tree and a folder outside Git', async () => {
    let clean = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-git-clean-'));
    let plain = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-git-plain-'));
    try {
      git(clean, 'init', '-q', '-b', 'main');
      write(clean, 'a.txt', 'a\n');
      commitAll(clean, 'base');
      let cleanResult = await listWorkingChanges(clean);
      assert.equal(cleanResult.repository, true);
      assert.equal(cleanResult.repositoryPrefix, '');
      assert.equal(cleanResult.totals.files, 0);

      let plainResult = await listWorkingChanges(plain);
      assert.equal(plainResult.repository, false);
      assert.deepEqual(plainResult.staged, []);
    } finally {
      fs.rmSync(clean, {
        recursive: true,
        force: true,
      });
      fs.rmSync(plain, {
        recursive: true,
        force: true,
      });
    }
  });

  it('serves the list and one diff over HTTP routes by project id', async () => {
    let routes = createGitChangesRoutes({
      projectRoot: os.tmpdir(),
      stateGraph: {
        getProjectHistory: () => [
          {
            id: 'app',
            path: projectDir,
          },
        ],
      },
    });
    let listRes = makeRes();
    await routes['GET /api/git/changes'](makeReq('/api/git/changes?projectId=app'), listRes);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json().totals.files, 6);

    let diffRes = makeRes();
    await routes['GET /api/git/diff'](makeReq('/api/git/diff?projectId=app&path=src%2Fmain.js&area=unstaged'), diffRes);
    assert.equal(diffRes.status, 200);
    assert.match(diffRes.json().patch, /\+let d = 4;/);

    let unknownRes = makeRes();
    await routes['GET /api/git/changes'](makeReq('/api/git/changes?projectId=nope'), unknownRes);
    assert.equal(unknownRes.status, 400);
  });

  it('exposes the change list and diffs as portal agent tools', async () => {
    let toolNames = ORCHESTRATOR_META_TOOLS.map((tool) => tool.name);
    assert.ok(toolNames.includes('list_git_changes'));
    assert.ok(toolNames.includes('get_git_diff'));

    let options = {
      stateGraph: {
        getProjectHistory: () => [
          {
            id: 'app',
            path: projectDir,
          },
        ],
      },
    };
    let listed = await handlePortalOrchestratorTool({ projectRoot: os.tmpdir() }, 'list_git_changes', { projectId: 'app' }, 'mcp', options);
    let list = JSON.parse(listed.content[0].text);
    assert.equal(list.ok, true);
    assert.equal(list.totals.files, 6);

    let diffResult = await handlePortalOrchestratorTool({ projectRoot: os.tmpdir() }, 'get_git_diff', {
      projectId: 'app',
      path: 'notes/todo.md',
      area: 'untracked',
    }, 'mcp', options);
    assert.match(JSON.parse(diffResult.content[0].text).patch, /\+first/);

    let failed = await handlePortalOrchestratorTool({ projectRoot: os.tmpdir() }, 'get_git_diff', {
      projectId: 'app',
      path: '../outside.txt',
    }, 'mcp', options);
    assert.equal(failed.isError, true);
  });
});
