import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const { __stateSyncTest } = await import('../../web/state-sync.js');
const { persistLayout, readLayout } = await import('../../web/common/ui-state.js');

let posted = [];
let originalFetch = globalThis.fetch;

beforeEach(() => {
  posted = [];
  globalThis.fetch = async (url, options) => {
    posted.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ ok: true }) };
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function layoutTree(collapsed) {
  return {
    id: 'root',
    type: 'split',
    first: {
      id: 'tree',
      type: 'panel',
      panelType: 'file-tree',
      collapsed,
      ...(collapsed ? {
        autoCollapsed: true,
        manualExpanded: false,
      } : {}),
    },
    second: {
      id: 'code',
      type: 'panel',
      panelType: 'code-viewer',
    },
  };
}

describe('workspace layout: one POST /api/ui per settled layout (P4)', () => {
  it('sends the default tree and its responsive auto collapse of a first switch as one layout', async () => {
    __stateSyncTest.applySnapshot({ v: Date.now(), state: { ui: {}, layouts: {} } });
    persistLayout('pg-layout-v4-posts-b-explorer', layoutTree(false));
    persistLayout('pg-layout-v4-posts-b-explorer', layoutTree(true));
    assert.equal(readLayout('pg-layout-v4-posts-b-explorer').first.autoCollapsed, true);

    await delay(400);
    assert.deepEqual(posted, [
      {
        path: 'layouts/pg-layout-v4-posts-b-explorer',
        value: layoutTree(true),
      },
    ]);
  });

  it('does not send a layout the synced state already holds', async () => {
    __stateSyncTest.applySnapshot({
      v: Date.now(),
      state: {
        ui: {},
        layouts: {
          'pg-layout-v4-posts-a-explorer': layoutTree(true),
        },
      },
    });
    persistLayout('pg-layout-v4-posts-a-explorer', layoutTree(true));

    await delay(400);
    assert.deepEqual(posted, []);
  });
});
