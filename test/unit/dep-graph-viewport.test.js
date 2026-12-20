import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

const { __stateSyncTest } = await import('../../web/state-sync.js');
const { GraphViewportMemory } = await import('../../web/panels/dep-graph-viewport.js');

let posted = [];
let originalFetch = globalThis.fetch;

beforeEach(() => {
  posted = [];
  globalThis.fetch = async (url, options) => {
    posted.push({
      url,
      body: JSON.parse(options.body),
    });
    return {
      ok: true,
      json: async () => ({ ok: true }),
    };
  };
  __stateSyncTest.applySnapshot({
    v: 1,
    state: {
      ui: {},
    },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
});

afterEach(() => {
  mock.timers.reset();
  globalThis.fetch = originalFetch;
});

function applyServerViewports(graphViewports) {
  __stateSyncTest.applySnapshot({
    v: 2,
    state: {
      ui: {
        graphViewports,
      },
    },
  });
}

describe('GraphViewportMemory', () => {
  it('keeps the last manual viewport per view key until it is forgotten', async () => {
    let key = 'pg-graph-viewport-v1-project-a-tree-root';
    let memory = new GraphViewportMemory(() => key);
    memory.save({
      zoom: 0.6,
      panX: 10,
      panY: 20,
    });
    memory.save({
      zoom: 0.9,
      panX: -40,
      panY: 12,
    });
    assert.equal(posted.length, 0, 'saves wait for the pan or zoom to settle');
    mock.timers.tick(600);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.path, `ui/graphViewports/${key}`);
    applyServerViewports({
      [key]: posted[0].body.value,
    });
    assert.deepEqual(memory.read(), {
      zoom: 0.9,
      panX: -40,
      panY: 12,
    });

    key = 'pg-graph-viewport-v1-project-b-tree-root';
    assert.equal(memory.read(), null, 'another project has its own viewport');

    key = 'pg-graph-viewport-v1-project-a-tree-root';
    memory.forget();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(posted[1].body, {
      path: `ui/graphViewports/${key}`,
      value: null,
    });
  });

  it('ignores an invalid viewport', () => {
    let memory = new GraphViewportMemory(() => 'pg-graph-viewport-v1-project-a-tree-root');
    memory.save({
      zoom: 0,
      panX: 0,
      panY: 0,
    });
    mock.timers.tick(600);
    assert.equal(posted.length, 0);
  });
});
