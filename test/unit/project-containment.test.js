import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { knownProjectRoots, resolveContainedPath, resolveProjectDir } from '../../src/node/server/project-containment.js';
import {
  browserMcpCallRefusal,
  browserToolRefusal,
} from '../../src/node/server/browser-tool-policy.js';

let base;
let portalRoot;
let otherProject;
let outside;
let context;

before(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'containment-')));
  portalRoot = path.join(base, 'portal');
  otherProject = path.join(base, 'other-project');
  outside = path.join(base, 'outside');
  for (let dir of [
    path.join(portalRoot, 'src'),
    path.join(portalRoot, 'packages', 'nested-repo', '.git'),
    path.join(otherProject, 'lib'),
    outside,
  ]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(portalRoot, 'src', 'a.js'), 'export let a = 1;\n');
  fs.writeFileSync(path.join(portalRoot, 'packages', 'nested-repo', 'index.js'), 'export let b = 2;\n');
  fs.writeFileSync(path.join(otherProject, 'lib', 'c.js'), 'export let c = 3;\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
  fs.symlinkSync(outside, path.join(portalRoot, 'link-out'));
  fs.symlinkSync(outside, path.join(portalRoot, 'packages', 'linked-submodule'));
  fs.symlinkSync(path.join(portalRoot, 'src'), path.join(portalRoot, 'link-in'));
  context = {
    projectRoot: portalRoot,
    stateGraph: {
      getProjectHistory: () => [
        {
          id: 'other',
          path: otherProject,
        },
      ],
    },
  };
});

after(() => {
  fs.rmSync(base, {
    recursive: true,
    force: true,
  });
});

describe('project roots', () => {
  let registry = (projects) => ({
    projectRoot: '/portal',
    stateGraph: {
      getProjectHistory: () => projects,
    },
  });

  it('resolves registered projects by id only, to a root the containment check lists', () => {
    let roots = registry([
      {
        id: 'p1',
        path: '/work/p1/',
      },
      {
        id: 'relative',
        path: 'work/relative',
      },
      {
        id: 'no-path',
      },
    ]);
    assert.equal(resolveProjectDir('p1', roots), '/work/p1');
    assert.equal(resolveProjectDir(null, roots), '/portal');
    assert.deepEqual(knownProjectRoots(roots), [
      '/portal',
      '/work/p1',
    ]);
    for (let projectId of [
      'missing',
      'relative',
      'no-path',
    ]) {
      assert.throws(() => resolveProjectDir(projectId, roots), /Unknown project/, projectId);
    }
    assert.throws(() => resolveProjectDir('p1', { projectRoot: '/portal' }), /Unknown project/);
  });
});

describe('project containment', () => {
  let resolve = (requested, from = portalRoot) => resolveContainedPath(requested, {
    roots: knownProjectRoots(context),
    base: from,
  });

  it('accepts files of the start-up root, a registered project, a nested repository and links that stay inside', async () => {
    for (let requested of [
      'src/a.js',
      path.join(portalRoot, 'src', 'a.js'),
      path.join(otherProject, 'lib', 'c.js'),
      'packages/nested-repo/index.js',
      'link-in/a.js',
      'src/not-yet-created.js',
      '.',
    ]) {
      let result = await resolve(requested);
      assert.equal(result.ok, true, requested);
    }
  });

  it('refuses absolute paths, symlinks, submodule links, parent segments and encoded forms that leave the roots', async () => {
    let refused = {
      [path.join(outside, 'secret.txt')]: /outside the registered project roots/,
      '/etc/passwd': /outside/,
      'link-out/secret.txt': /outside/,
      'link-out': /outside/,
      'packages/linked-submodule/secret.txt': /outside/,
      '../outside/secret.txt': /parent directory/,
      'src/../../outside/secret.txt': /parent directory/,
      'link-in/../../outside/secret.txt': /parent directory/,
      '..\\outside\\secret.txt': /parent directory/,
      '%2e%2e/outside/secret.txt': /percent-encoded/,
      '..%2Foutside%2Fsecret.txt': /percent-encoded/,
      'src%5c..%5c..': /percent-encoded/,
      'src/a.js\0': /NUL/,
      '': /non-empty/,
    };
    for (let [requested, reason] of Object.entries(refused)) {
      let result = await resolve(requested);
      assert.equal(result.ok, false, requested);
      assert.match(result.reason, reason, requested);
    }
    assert.equal((await resolveContainedPath(42, { roots: [portalRoot], base: portalRoot })).ok, false);
  });

  it('applies the containment to the path arguments of browser tool calls', async () => {
    let call = (args) => browserMcpCallRefusal({
      serverName: 'project-graph',
      method: 'tools/call',
      params: {
        name: 'navigate',
        arguments: {
          action: 'usages',
          symbol: 'a',
          ...args,
        },
      },
    }, context);
    assert.equal(await call({ path: portalRoot }), null);
    assert.equal(await call({ path: '.', projectId: 'other' }), null);
    assert.match(await call({ path: outside }), /^path: .*outside/);
    assert.match(await call({ path: 'link-out' }), /^path: .*outside/);
    assert.match(await call({ path: '.', projectId: 'unknown' }), /Unknown project/);
    assert.match(await call({ cwd: '/' }), /^cwd: /);
    let docs = (file) => browserMcpCallRefusal({
      serverName: 'project-graph',
      method: 'tools/call',
      params: {
        name: 'docs',
        arguments: {
          action: 'get',
          path: portalRoot,
          file,
        },
      },
    }, context);
    assert.equal(await docs('src/a.js'), null);
    assert.match(await docs('../outside/secret.txt'), /^file: /);
  });
});

describe('browser tool allow-list', () => {
  it('lets the browser list tools and call the read tools the Portal UI uses', () => {
    for (let [serverName, name, action] of [
      ['project-graph', 'get_skeleton'],
      ['project-graph', 'compact', 'compact_file'],
      ['project-graph', 'compact', 'expand_file'],
      ['project-graph', 'navigate', 'usages'],
      ['project-graph', 'analyze', 'analysis_summary'],
      ['project-graph', 'docs', 'get'],
      ['agent-pool', 'list_tasks'],
      ['agent-pool', 'cancel_task'],
    ]) {
      assert.equal(browserToolRefusal(serverName, 'tools/call', {
        name,
        arguments: action ? { action } : {},
      }), null, `${serverName}/${name}.${action}`);
    }
    assert.equal(browserToolRefusal('any-server', 'tools/list', {}), null);
  });

  it('refuses Project Graph writes, unknown servers, unlisted tools and other methods', () => {
    for (let [serverName, name, action] of [
      ['project-graph', 'compact', 'edit'],
      ['project-graph', 'compact', 'beautify'],
      ['project-graph', 'compact', 'compact_all'],
      ['project-graph', 'compact', 'expand_project'],
      ['project-graph', 'compact', 'set_mode'],
      ['project-graph', 'compact', 'validate_pipeline'],
      ['project-graph', 'compact', undefined],
      ['project-graph', 'docs', 'generate'],
      ['project-graph', 'jsdoc', 'generate'],
      ['project-graph', 'set_custom_rule'],
      ['project-graph', 'filters', 'set'],
      ['project-graph', 'testing', 'pass'],
      ['project-graph', 'invalidate_cache'],
      ['project-graph', 'toString'],
      ['agent-pool', 'delegate_task'],
      ['filesystem', 'write_file'],
    ]) {
      assert.match(String(browserToolRefusal(serverName, 'tools/call', {
        name,
        arguments: action ? { action } : {},
      })), /not available to the browser/, `${serverName}/${name}.${action}`);
    }
    for (let method of ['resources/read', 'prompts/get', 'initialize']) {
      assert.match(String(browserToolRefusal('project-graph', method, {})), /method .* not available/, String(method));
    }
    assert.notEqual(browserToolRefusal('project-graph', undefined, {}), null);
  });
});
