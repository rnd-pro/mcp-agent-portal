import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { environmentHash, neededGates, readContent } from '../../scripts/test-gate/content.js';
import { createGateFixture } from './support/gate-fixture.js';

const FILES = ['test/unit/one.test.js'];

/** @type {ReturnType<typeof createGateFixture>} */
let fixture;
beforeEach((t) => { fixture = createGateFixture(t); });

/** @param {{gate?: string, files?: string[], environment?: string}} [subject] */
let read = (subject) => readContent(fixture.root, {
  gate: 'full',
  files: FILES,
  ...subject,
});

let addSubmodule = () => {
  let source = path.join(fixture.folder, 'module');
  fs.mkdirSync(source);
  fixture.git(['init', '--quiet'], source);
  fixture.git(['commit', '--quiet', '--allow-empty', '-m', 'one'], source);
  fixture.git(['submodule', 'add', '--quiet', source, 'packages/module']);
  fixture.commit({});
};

describe('the content key of a gate', () => {
  it('is equal for equal content, also under another commit', async () => {
    let before = await read();
    assert.deepEqual(before.unknown, []);
    fixture.git(['commit', '--quiet', '--allow-empty', '-m', 'same tree']);
    let after = await read();
    assert.notEqual(after.commit, before.commit);
    assert.equal(after.key, before.key);
  });

  it('is another one for another gate and other files', async () => {
    let keys = [
      await read(),
      await read({ gate: 'fast' }),
      await read({ files: ['test/unit/two.test.js'] }),
    ].map(({ key }) => key);
    assert.equal(new Set(keys).size, 3);
  });

  for (let [name, change] of Object.entries({
    'a committed file': () => fixture.commit({ 'source.js': 'changed' }),
    'the lockfile': () => fixture.commit({ 'package-lock.json': '{"changed": true}' }),
    'the installed packages': () => fixture.write('node_modules/.package-lock.json', '{"changed": true}'),
    'the built web client': () => fixture.write('dist/web/index.html', 'changed'),
    'a linked package': () => fs.symlinkSync('../test', path.join(fixture.root, 'node_modules', 'linked')),
  })) {
    it(`changes with ${name}`, async () => {
      let before = await read();
      change();
      let after = await read();
      assert.notEqual(after.key, before.key);
      assert.deepEqual(after.unknown, []);
    });
  }

  it('changes with a file beside the page of the built web client', async () => {
    fixture.write('dist/web/index.html', 'same');
    let before = await read();
    fixture.write('dist/web/added/app.js', '');
    assert.notEqual((await read()).key, before.key);
  });

  it('stays with another build time of the same web client', async () => {
    fixture.write('dist/web/index.html', 'same');
    fixture.write('dist/web/build-manifest.json', 'one');
    let before = await read();
    fixture.write('dist/web/build-manifest.json', 'two');
    assert.equal((await read()).key, before.key);
  });

  it('sees what is hidden inside a submodule', async () => {
    let folder = path.join(fixture.folder, 'repository', 'packages/module');
    addSubmodule();
    fs.writeFileSync(path.join(folder, 'part.js'), 'one');
    fixture.git(['add', 'part.js'], folder);
    fixture.git(['commit', '--quiet', '-m', 'part'], folder);
    fixture.commit({});
    assert.deepEqual((await read()).unknown, []);
    fixture.git(['update-index', '--assume-unchanged', 'part.js'], folder);
    fs.writeFileSync(path.join(folder, 'part.js'), 'two');
    fs.appendFileSync(path.resolve(folder, fixture.git(['rev-parse', '--git-path', 'info/exclude'], folder)), 'private.js\n');
    fs.writeFileSync(path.join(folder, 'private.js'), '');
    assert.deepEqual((await read()).unknown, [
      'packages/module: untracked files (1)',
      'packages/module: Git is told to hide changes of some files',
    ]);
  });

  it('changes with the commit of a submodule and with one that is not checked out', async () => {
    addSubmodule();
    let before = await read();
    assert.deepEqual(before.unknown, []);
    fixture.git(['commit', '--quiet', '--allow-empty', '-m', 'two'], path.join(fixture.root, 'packages/module'));
    assert.deepEqual((await read()).unknown, ['uncommitted changes (1)']);
    fixture.commit({});
    let after = await read();
    assert.deepEqual(after.unknown, []);
    assert.notEqual(after.key, before.key);
    fixture.write('packages/module/node_modules/.package-lock.json', '{}');
    assert.notEqual((await read()).key, after.key, 'the packages installed in a submodule count');
    fixture.git(['submodule', 'deinit', '--quiet', '--force', 'packages/module']);
    assert.notEqual((await read()).key, after.key);
  });

  for (let [object, property] of /** @type {[any, string][]} */ ([[process, 'version'], [process, 'platform'], [process, 'arch'], [os, 'release']])) {
    it(`changes with the ${property} of the host`, async (t) => {
      let before = await read();
      let original = Object.getOwnPropertyDescriptor(object, property);
      t.after(() => Object.defineProperty(object, property, original));
      Object.defineProperty(object, property, {
        ...original,
        value: property === 'release' ? () => 'another' : 'another',
      });
      assert.notEqual((await read()).key, before.key);
    });
  }

  it('changes with a variable the tests see, not with one of a session', () => {
    let of = (name) => environmentHash({
      ...process.env,
      [name]: 'another',
    });
    for (let name of ['TZ', 'TMPDIR', 'PORTAL_FIXTURE', 'AGENT_POOL_ADMISSION']) assert.notEqual(of(name), environmentHash(), name);
    for (let name of ['AGENT_PORTAL_TASK_SECRET', 'PORTAL_MCP_URL', 'AGENT_POOL_LEDGER_DIR', 'EDITOR']) assert.equal(of(name), environmentHash(), name);
  });

  it('changes with the environment of the caller', async () => {
    assert.notEqual((await read({ environment: 'another' })).key, (await read()).key);
  });

  it('changes with the browser, for the browser gate only', async () => {
    let browser = path.join(fixture.folder, 'browser');
    fs.writeFileSync(browser, 'one');
    fixture.commit({ 'test/browser/support/chrome.js': `export let findChrome = () => ${JSON.stringify(browser)};\n` });
    let both = async () => [await read({ gate: 'browser' }), await read()].map(({ key }) => key);
    let before = await both();
    fs.writeFileSync(browser, 'updated');
    let after = await both();
    assert.notEqual(after[0], before[0]);
    assert.equal(after[1], before[1]);
  });

  for (let [reason, change] of Object.entries({
    'uncommitted changes (1)': () => fixture.write('source.js', 'changed'),
    'untracked files (1)': () => fixture.write('new.js', ''),
    'a test file is not tracked': () => {
      fixture.git(['rm', '--quiet', '--cached', FILES[0]]);
      fixture.git(['commit', '--quiet', '-m', 'forget']);
    },
    'Git is told to hide changes of some files': () => {
      fixture.git(['update-index', '--skip-worktree', 'source.js']);
      fixture.write('source.js', 'changed');
    },
    'the installed packages have no npm record': () => fs.rmSync(path.join(fixture.root, 'node_modules/.package-lock.json')),
    'the linked package linked is outside this checkout': () => fs.symlinkSync(fixture.folder, path.join(fixture.root, 'node_modules', 'linked')),
    'the linked package @scope/linked is outside this checkout': () => {
      fs.mkdirSync(path.join(fixture.root, 'node_modules', '@scope'));
      fs.symlinkSync(fixture.folder, path.join(fixture.root, 'node_modules', '@scope', 'linked'));
    },
  })) {
    it(`is not trusted: ${reason}`, async () => {
      change();
      assert.ok((await read()).unknown.includes(reason));
    });
  }

  it('is not trusted with a file that only a private rule hides', async () => {
    fs.appendFileSync(path.join(fixture.root, '.git', 'info', 'exclude'), 'private.js\n');
    fixture.write('private.js', '');
    assert.deepEqual((await read()).unknown, ['untracked files (1)']);
  });
});

describe('the gates a change needs', () => {
  for (let [file, gates] of Object.entries({
    'CONTRIBUTING.md': ['full'],
    'docs/guide.md': ['full'],
    'desktop/ui/page.html': ['full'],
    'test/unit/two.test.js': ['full'],
    'test/integration/three.test.js': ['full'],
    'README.md': ['browser', 'full'],
    'src/node/state-graph.js': ['browser', 'full'],
    'src/node/proxy/mcp-proxy.js': ['browser', 'full'],
    'packages/agent-pool-mcp': ['browser', 'full'],
    'new-folder/file.js': ['browser', 'full'],
    'web/app.js': ['browser', 'full'],
    'demo/page.html': ['browser', 'full'],
    'packages/symbiote-ui': ['browser', 'full'],
    'package.json': ['browser', 'full'],
  })) {
    it(`${file}: ${gates.join(', ')}`, () => {
      assert.deepEqual(neededGates(fixture.root, 'main'), []);
      fixture.git(['checkout', '--quiet', '-b', 'work']);
      fixture.commit({ [file]: 'changed' });
      assert.deepEqual(neededGates(fixture.root, 'main'), gates);
    });
  }

  it('sees changes that are not committed yet, also a removed web file', () => {
    fixture.write('web/new.js', '');
    assert.deepEqual(neededGates(fixture.root, 'main'), ['browser', 'full']);
    fixture.commit({});
    fixture.git(['mv', 'web/new.js', 'moved.js']);
    assert.deepEqual(neededGates(fixture.root, 'main'), ['browser', 'full']);
  });
});
