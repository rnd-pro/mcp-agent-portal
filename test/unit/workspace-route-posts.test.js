import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

// The route module shares this state-sync instance through ui-state.js.
const { __stateSyncTest } = await import('../../web/state-sync.js');
const { rememberWorkspaceRoute } = await import('../../web/components/ProjectTabs/workspace-routes.js');
const { markStaleWhileDisconnected } = await import('../../web/common/connection-stale.js');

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

describe('workspace routes: one POST /api/ui per changed key (P4)', () => {
  it('serializes changes to each route while a previous save is pending', async () => {
    __stateSyncTest.applySnapshot({ v: Date.now(), state: { ui: { workspaces: {} } } });
    let route = '#explorer/src/a.js?project=posts-a';
    rememberWorkspaceRoute(route);
    assert.equal(posted.length, 2);

    // A tab switch remembers the route it leaves again, and the hash change remembers the same route once more.
    rememberWorkspaceRoute(route);
    rememberWorkspaceRoute(route);
    assert.equal(posted.length, 2);

    rememberWorkspaceRoute('#explorer/src/b.js?project=posts-a');
    assert.equal(posted.length, 2);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(posted.slice(2).map((item) => item.path), [
      'ui/workspaces/posts-a/routeHash',
      'ui/workspaces/posts-a/sectionRoutes/explorer',
    ]);
  });
});

describe('stale mark while live updates are disconnected (P10)', () => {
  it('marks the view after the grace time, clears it on reconnect, and ignores a quick reconnect', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let listener = null;
    let source = {
      onStatus(callback) {
        listener = callback;
        callback('open');
        return () => {
          listener = null;
        };
      },
    };
    let attributes = new Map();
    let el = {
      toggleAttribute: (name, on) => (on ? attributes.set(name, '') : attributes.delete(name)),
      hasAttribute: (name) => attributes.has(name),
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name),
    };
    let stop = markStaleWhileDisconnected(el, () => 'may be out of date', source);
    assert.equal(el.hasAttribute('stale'), false);

    listener('closed');
    t.mock.timers.tick(500);
    listener('open');
    t.mock.timers.tick(1000);
    assert.equal(el.hasAttribute('stale'), false, 'a reconnect inside the grace time marks nothing');

    listener('closed');
    t.mock.timers.tick(1000);
    assert.equal(el.hasAttribute('stale'), true);
    assert.equal(attributes.get('title'), 'may be out of date');
    assert.equal(attributes.get('aria-description'), 'may be out of date');

    listener('open');
    assert.equal(el.hasAttribute('stale'), false);
    assert.equal(attributes.has('title'), false);

    listener('closed');
    t.mock.timers.tick(1000);
    stop();
    assert.equal(el.hasAttribute('stale'), false);
    assert.equal(listener, null);
  });
});
