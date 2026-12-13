import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createPanelPolling } from '../../web/common/panel-polling.js';
import { panelShowsProject, panelWorkspaceProject } from '../../web/common/workspace-scope.js';

let ROOT = path.resolve(import.meta.dirname, '..', '..');

// App-lifetime singletons keep their listeners; AgentChat lifecycle belongs to the chat events work.
let LIFETIME_EXEMPT = new Set([
  'web/components/ProjectTabs/ProjectPicker.js',
  'web/components/QuickOpen/QuickOpen.js',
  'web/panels/AgentChat/AgentChat.js',
]);

function methodBody(source, name) {
  let start = source.search(new RegExp(`\\n\\s+${name}\\(\\)\\s*\\{`));
  if (start < 0) return null;
  let open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (!depth) return source.slice(open, index + 1);
  }
  return null;
}

function componentSources() {
  return fs.readdirSync(path.join(ROOT, 'web'), { recursive: true })
    .filter((file) => String(file).endsWith('.js'))
    .map((file) => `web/${String(file).replaceAll(path.sep, '/')}`)
    .filter((file) => !LIFETIME_EXEMPT.has(file))
    .map((file) => ({
      file,
      source: fs.readFileSync(path.join(ROOT, file), 'utf8'),
    }))
    .filter(({ source }) => /class \w+ extends \w+/.test(source));
}

test('components with bus, window or state listeners release them on destroy, not on a layout move', () => {
  let problems = [];
  for (let { file, source } of componentSources()) {
    let listens = /\b(events|dashEvents|window)\.addEventListener\(|stateSync\.on\(/.test(source);
    let destroy = methodBody(source, 'destroyCallback');
    let disconnect = methodBody(source, 'disconnectedCallback');
    if (listens && !destroy) problems.push(`${file}: listeners without destroyCallback`);
    if (disconnect && /removeEventListener\(|\.abort\(\)|_unsub|unsubscribe|[Oo]bserver\??\.disconnect\(\)/.test(disconnect)) {
      problems.push(`${file}: one-time teardown in disconnectedCallback`);
    }
    if (disconnect && !disconnect.includes('super.disconnectedCallback(')) {
      problems.push(`${file}: disconnectedCallback without super`);
    }
  }
  assert.deepEqual(problems, []);
});

test('panel polling runs only while connected and shown, and refreshes when shown again', () => {
  let runs = [];
  let timers = new Map();
  let nextId = 0;
  let { setInterval: originalSet, clearInterval: originalClear } = globalThis;
  globalThis.setInterval = (run, everyMs) => {
    nextId += 1;
    timers.set(nextId, {
      run,
      everyMs,
    });
    return nextId;
  };
  globalThis.clearInterval = (id) => timers.delete(id);
  try {
    let polling = createPanelPolling([
      {
        everyMs: 5000,
        run: () => runs.push('status'),
      },
      {
        everyMs: 3000,
        run: () => runs.push('approvals'),
      },
    ]);
    assert.equal(polling.running, false);

    polling.connect();
    assert.equal(polling.running, true);
    assert.deepEqual([...timers.values()].map((timer) => timer.everyMs), [5000, 3000]);
    assert.deepEqual(runs, [], 'the panel loads its first data itself');

    polling.suspend();
    assert.equal(timers.size, 0, 'a hidden panel keeps no interval');
    polling.resume();
    assert.equal(timers.size, 2);
    assert.deepEqual(runs, ['status', 'approvals'], 'a panel shown again refreshes once');

    polling.connect();
    assert.equal(timers.size, 2, 'a repeated connect adds no interval');

    polling.disconnect();
    assert.equal(timers.size, 0, 'a moved panel keeps no interval');
    polling.suspend();
    polling.connect();
    assert.equal(timers.size, 0, 'a reconnect while hidden stays paused');
  } finally {
    globalThis.setInterval = originalSet;
    globalThis.clearInterval = originalClear;
  }
});

test('a panel inside a project workspace shows only that project', () => {
  let panelIn = (projectId) => ({
    has: (key) => key === '^workspaceProjectId',
    $: {
      '^workspaceProjectId': projectId,
    },
  });
  let outside = {
    has: () => false,
    $: {},
  };

  assert.equal(panelWorkspaceProject(panelIn('shop-web')), 'shop-web');
  assert.equal(panelShowsProject(panelIn('shop-web'), 'shop-web'), true);
  assert.equal(panelShowsProject(panelIn('shop-web'), 'shop-api'), false);
  assert.equal(panelShowsProject(panelIn(null), null), true, 'the global workspace shows the global scope');
  assert.equal(panelShowsProject(panelIn(null), 'shop-api'), false);
  assert.equal(panelWorkspaceProject(outside), undefined);
  assert.equal(panelShowsProject(outside, 'shop-api'), true, 'a panel outside any workspace follows the active project');
});
