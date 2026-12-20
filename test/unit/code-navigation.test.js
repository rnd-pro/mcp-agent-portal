import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  changedNodes,
  createNavigationHistory,
  declarationLine,
  fileOutline,
  historyKey,
  skeletonSymbols,
} from '../../web/common/code-navigation.js';
import { createProjectGraphRoutes, readProjectChangedFiles } from '../../src/node/server/routes/project-graph-routes.js';
import { NAVIGATION_LOCALE_MESSAGES } from '../../web/common/navigation-locales.js';

let SKELETON = {
  L: {
    RC5: 'runtimeRouteCheck',
    SD2: 'routeStopDetail',
    rS12: 'runtimeSuspension',
    BS: 'BoardService',
  },
  n: {
    BS: {
      m: 3,
      f: 'src/board.js',
      l: 12,
    },
  },
  X: {
    'src/run-controls.js': [
      'RC5',
      'SD2',
      'rS12',
      '256',
    ],
    'src/board.js': [
      'BS',
    ],
  },
};

let RUN_CONTROLS_TEXT = [
  "import { runTasks } from './tasks.js';",
  '',
  'export function runtimeRouteCheck(run, tasks) {',
  '  return runTasks(run, tasks);',
  '}',
  '',
  'export const routeStopDetail = (cardId) => cardId;',
  '',
  'export async function runtimeSuspension(run) {',
  '  return run;',
  '}',
].join('\n');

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

// Commits through plumbing, so no commit hooks of the machine run.
function commitAll(root, message) {
  git(root, 'add', '-A');
  let tree = git(root, 'write-tree').trim();
  let parent = tryGit(root, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}').trim();
  let commit = git(root, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message).trim();
  git(root, 'update-ref', 'HEAD', commit);
  return commit;
}

function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args);
  } catch {
    return '';
  }
}

let roots = [];
function makeRepo(name) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), `portal-code-nav-${name}-`));
  roots.push(root);
  git(root, 'init', '-q', '-b', 'main');
  write(root, `${name}/a.js`, 'export function a() {}\n');
  write(root, `${name}/b.js`, 'export function b() {}\n');
  let base = commitAll(root, 'base');
  write(root, `${name}/a.js`, 'export function a() { return 1; }\n');
  write(root, `${name}/c.js`, 'export function c() {}\n');
  let head = commitAll(root, 'change');
  return {
    root,
    base,
    head,
  };
}

after(() => {
  for (let root of roots) fs.rmSync(root, {
    recursive: true,
    force: true,
  });
});

describe('code navigation history', () => {
  it('goes back to the location a jump left and forward again; a new jump clears forward', () => {
    let history = createNavigationHistory();
    let board = {
      projectId: 'p',
      path: 'src/board.js',
      line: 7127,
    };
    let controls = {
      projectId: 'p',
      path: 'src/run-controls.js',
      line: 19,
    };
    assert.equal(history.canBack(), false);
    history.push(board);
    assert.deepEqual(history.back(controls), board);
    assert.equal(history.canForward(), true);
    assert.deepEqual(history.forward(board), controls);
    history.push(controls);
    history.push(controls);
    assert.deepEqual(history.back(board), controls);
    assert.deepEqual(history.back(controls), board);
    assert.equal(history.back(board), null);
    history.push(board);
    assert.equal(history.canForward(), false);
  });

  it('keeps a bounded number of locations', () => {
    let history = createNavigationHistory(2);
    for (let line = 1; line <= 4; line++) history.push({
      projectId: null,
      path: 'a.js',
      line,
    });
    assert.equal(history.back(null).line, 4);
    assert.equal(history.back(null).line, 3);
    assert.equal(history.back(null), null);
  });

  it('maps Alt+Left/Right and Ctrl+-/Ctrl+Shift+- to back and forward', () => {
    assert.equal(historyKey(/** @type {any} */ ({ altKey: true, key: 'ArrowLeft' })), 'back');
    assert.equal(historyKey(/** @type {any} */ ({ altKey: true, key: 'ArrowRight' })), 'forward');
    assert.equal(historyKey(/** @type {any} */ ({ ctrlKey: true, key: '-' })), 'back');
    assert.equal(historyKey(/** @type {any} */ ({ ctrlKey: true, shiftKey: true, key: '_' })), 'forward');
    assert.equal(historyKey(/** @type {any} */ ({ altKey: true, shiftKey: true, key: 'ArrowLeft' })), null);
    assert.equal(historyKey(/** @type {any} */ ({ key: 'ArrowLeft' })), null);
  });
});

describe('skeleton symbols', () => {
  it('lists exported functions and classes by full name and leaves out aliases the legend does not resolve', () => {
    let symbols = skeletonSymbols(SKELETON);
    assert.deepEqual(symbols.map((symbol) => symbol.name).sort(), [
      'BoardService',
      'routeStopDetail',
      'runtimeRouteCheck',
      'runtimeSuspension',
    ]);
    assert.equal(symbols.some((symbol) => symbol.name === '256' || /^[A-Z0-9]{2,4}$/.test(symbol.name)), false);
    assert.equal(symbols.find((symbol) => symbol.name === 'BoardService').line, 12);
  });

  it('builds a file outline in line order, with declaration lines read from the file text', () => {
    let outline = fileOutline(SKELETON, 'src/run-controls.js', RUN_CONTROLS_TEXT);
    assert.deepEqual(outline.map((symbol) => [symbol.name, symbol.line]), [
      ['runtimeRouteCheck', 3],
      ['routeStopDetail', 7],
      ['runtimeSuspension', 9],
    ]);
    assert.equal(declarationLine(['let $x = 1;'], '$x'), 1);
    assert.equal(declarationLine(['callRuntime();'], 'callRuntime'), null);
  });

  it('lists every changed file with its symbols and no alias names', () => {
    let nodes = changedNodes(SKELETON, [
      {
        path: 'src/run-controls.js',
        status: 'modified',
      },
      {
        path: 'README.md',
        status: 'added',
      },
    ]);
    assert.equal(nodes.length, 2);
    assert.deepEqual(nodes[0].symbols, [
      'runtimeRouteCheck',
      'routeStopDetail',
      'runtimeSuspension',
    ]);
    assert.deepEqual(nodes[1], {
      path: 'README.md',
      status: 'added',
      symbols: [],
    });
  });

  it('has the same navigation text keys in every locale', () => {
    let keys = Object.keys(NAVIGATION_LOCALE_MESSAGES.en).sort();
    assert.deepEqual(Object.keys(NAVIGATION_LOCALE_MESSAGES.ru).sort(), keys);
    assert.deepEqual(Object.keys(NAVIGATION_LOCALE_MESSAGES.es).sort(), keys);
  });

  // tPortal adds the "portal." prefix itself; a call with "portal.nav.x" showed the raw key in the browser.
  it('names only defined navigation texts in its tPortal calls', () => {
    let sources = [
      'web/panels/CodeViewer/code-navigator.js',
      'web/components/QuickOpen/QuickOpen.js',
    ].map((file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')).join('\n');
    let used = [...sources.matchAll(/tPortal\(['`]([\w.]+?)['`$]/g)].map((match) => match[1]).filter((key) => key.includes('nav'));
    assert.ok(used.length > 10);
    for (let key of used) {
      let name = key.endsWith('.') ? key.slice(0, -1) : key;
      let defined = Object.keys(NAVIGATION_LOCALE_MESSAGES.en).some((entry) => entry === `portal.${name}` || entry.startsWith(`portal.${name}.`));
      assert.ok(defined, `tPortal('${key}') has no portal.${name} text`);
    }
  });
});

describe('changed files of a project', () => {
  it('reads a range and the working tree with Git in the project folder', async () => {
    let repo = makeRepo('pool');
    let range = await readProjectChangedFiles(repo.root, {
      base: repo.base,
      head: repo.head,
    });
    assert.deepEqual(range.files.map((file) => [file.path, file.status]), [
      ['pool/a.js', 'modified'],
      ['pool/c.js', 'added'],
    ]);
    write(repo.root, 'pool/b.js', 'export function b() { return 2; }\n');
    let worktree = await readProjectChangedFiles(repo.root, {});
    assert.deepEqual(worktree.files.map((file) => file.path), ['pool/b.js']);
    assert.equal(worktree.head, 'worktree');
  });

  it('serves the files of the project named by projectId, not of the server folder, and refuses bad revisions', async () => {
    let serverRepo = makeRepo('server');
    let projectRepo = makeRepo('project');
    let routes = createProjectGraphRoutes({
      projectRoot: serverRepo.root,
      stateGraph: {
        getProjectHistory: () => [
          {
            id: 'project-a',
            path: projectRepo.root,
          },
        ],
      },
    });
    let call = async (query) => {
      let res = {
        status: 200,
        body: '',
        writeHead(status) {
          this.status = status;
        },
        setHeader() {},
        end(body = '') {
          this.body = body;
        },
      };
      await routes['GET /api/project-graph/changed-files']({
        url: `/api/project-graph/changed-files?${query}`,
      }, res);
      return {
        status: res.status,
        body: JSON.parse(res.body),
      };
    };
    let ok = await call(`projectId=project-a&base=${projectRepo.base}&head=${projectRepo.head}`);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.files.map((file) => file.path), [
      'project/a.js',
      'project/c.js',
    ]);
    let refused = await call('projectId=project-a&base=--output=x&head=HEAD');
    assert.equal(refused.status, 400);
    let unknown = await call('projectId=missing');
    assert.equal(unknown.status, 400);
    assert.equal(tryGit(projectRepo.root, 'status', '--porcelain').trim(), '');
  });
});
