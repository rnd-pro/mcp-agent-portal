import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { document, CustomEvent } = parseHTML('<!doctype html><html><body></body></html>');

const { GraphLoadState } = await import('../../web/panels/dep-graph-load.js');
const { loadProjectGraphMetadata } = await import('../../web/common/graph-metadata.js');
const { tPortal } = await import('../../web/common/localization.js');

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Skeleton requests the test answers one by one. */
function createApp(activeProjectId = 'alpha') {
  let requests = [];
  let emitted = [];
  let app = {
    activeProjectId,
    state: {
      skeleton: null,
      skeletonProjectId: undefined,
    },
    api: (route, params, { signal } = {}) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      requests.push({
        route,
        projectId: params.projectId,
        resolve,
        reject,
      });
    }),
    emit: (name, detail) => emitted.push({
      name,
      detail,
    }),
    getActiveRouteProjectId: () => app.activeProjectId,
    skeletonMatchesProject: () => true,
  };
  return {
    app,
    requests,
    emitted,
  };
}

/** A graph panel outside a workspace: it records what its build overlay is asked to do. */
function createPanel() {
  let panel = document.createElement('pg-dep-graph');
  let region = document.createElement('sn-async-state');
  panel.append(region);
  let overlay = [];
  panel.style.display = '';
  Object.assign(panel, {
    offsetWidth: 1,
    _routePrefix: 'graph',
    _showLoader: () => overlay.push('show'),
    _hideLoader: () => overlay.push('hide'),
    _setProgress: (pct, phase) => overlay.push(`progress ${phase}`),
  });
  return {
    panel,
    region,
    overlay,
  };
}

function createLoad({ graphOf = null, activeProjectId = 'alpha' } = {}) {
  let { app, requests, emitted } = createApp(activeProjectId);
  let { panel, region, overlay } = createPanel();
  let load = new GraphLoadState(/** @type {any} */ (panel), region, {
    app,
    hasGraph: (projectId) => graphOf === projectId,
  });
  return {
    app,
    requests,
    emitted,
    region,
    overlay,
    panel,
    load,
  };
}

describe('graph skeleton load state', () => {
  // S08: a failed skeleton left "Loading / Initializing..." over the graph for good.
  it('replaces the build overlay with a failed region and Retry when the skeleton fails', async () => {
    let { requests, region, overlay, load } = createLoad();
    load.fetch('alpha');
    assert.deepEqual(overlay, [
      'show',
      `progress ${tPortal('graph.phase.loading')}`,
    ]);
    requests[0].reject(new Error('injected 500'));
    await tick();

    assert.equal(overlay.at(-1), 'hide');
    assert.equal(region.getAttribute('state'), 'failed');
    assert.equal(region.getAttribute('failed-text'), tPortal('graph.loadFailed'));
    assert.equal(region.getAttribute('error-text'), 'injected 500');
    assert.equal(region.getAttribute('status-text'), tPortal('graph.loadFailed'));
    assert.equal(region.getAttribute('retry-text'), tPortal('text.retry'));
  });

  it('keeps a drawn graph of the same project when its refresh fails', () => {
    let { region, overlay, load } = createLoad({ graphOf: 'alpha' });
    load.fail('alpha', new Error('injected 500'));

    assert.deepEqual(overlay, []);
    assert.equal(region.getAttribute('state'), 'ready');
    assert.equal(region.getAttribute('failed-text'), tPortal('graph.refreshFailed'));
    assert.equal(region.getAttribute('error-text'), 'injected 500');
  });

  it('retries from the failed region and settles once the skeleton arrives', async () => {
    let { app, requests, emitted, region, load } = createLoad();
    load.fetch('alpha');
    requests[0].reject(new Error('injected 500'));
    await tick();

    region.dispatchEvent(new CustomEvent('async-state-retry'));
    assert.equal(requests.length, 2);
    let skeleton = { n: {} };
    requests[1].resolve(skeleton);
    await tick();

    assert.equal(region.getAttribute('state'), 'idle');
    assert.equal(region.hasAttribute('error-text'), false);
    assert.equal(app.state.skeleton, skeleton);
    assert.equal(app.state.skeletonProjectId, 'alpha');
    assert.deepEqual(emitted.map((item) => item.name), ['skeleton-loaded']);
  });

  it('retry emits skeleton-loaded when no shared skeleton of the project is loaded', async () => {
    let { requests, emitted, region, load } = createLoad();
    load.fetch('alpha');
    requests[0].reject(new Error('injected 500'));
    await tick();

    region.dispatchEvent(new CustomEvent('async-state-retry'));
    requests[1].resolve({ n: {} });
    await tick();

    assert.deepEqual(emitted.map((item) => item.name), ['skeleton-loaded']);
  });

  it('retry emits skeleton-detailed when a shared compact skeleton of the project is loaded', async () => {
    let { app, requests, emitted, region, load } = createLoad();
    app.state.skeletonProjectId = 'alpha';
    app.state.skeleton = { n: {} };
    load.fetch('alpha');
    requests[0].reject(new Error('injected 500'));
    await tick();

    region.dispatchEvent(new CustomEvent('async-state-retry'));
    requests[1].resolve({ n: {}, I: {} });
    await tick();

    assert.deepEqual(emitted.map((item) => item.name), ['skeleton-detailed']);
  });

  it('requests the imports detail once while visible and nothing while hidden', () => {
    let { app, requests, overlay, panel, load } = createLoad();
    app.state.skeletonProjectId = 'alpha';
    app.state.skeleton = { n: {} };
    panel.style.display = 'none';
    load.waitForSkeleton('alpha');
    assert.equal(requests.length, 0);
    assert.equal(overlay[0], 'show');

    panel.style.display = '';
    load.waitForSkeleton('alpha');
    load.waitForSkeleton('alpha');
    assert.equal(requests.length, 1);
  });

  it('does not request while an imports detail is already loaded for the project', () => {
    let { app, requests, load } = createLoad();
    app.state.skeletonProjectId = 'alpha';
    app.state.skeleton = { n: {}, I: {} };
    load.waitForSkeleton('alpha');
    assert.equal(requests.length, 0);
  });

  it('requests the detail of the other project after a switch', () => {
    let { app, requests, load } = createLoad();
    app.state.skeletonProjectId = 'beta';
    load.waitForSkeleton('alpha');
    assert.equal(requests.length, 1);
  });

  it('ignores the late answer of an earlier request after A, B, A', async () => {
    let { app, requests, emitted, load } = createLoad();
    load.fetch('alpha');
    app.activeProjectId = 'beta';
    load.fetch('beta');
    app.activeProjectId = 'alpha';
    load.fetch('alpha');

    requests[0].resolve({ id: 'alpha first' });
    requests[1].resolve({ id: 'beta' });
    await tick();
    assert.deepEqual(emitted, []);

    requests[2].resolve({ id: 'alpha second' });
    await tick();
    assert.deepEqual(emitted.map((item) => item.detail.id), ['alpha second']);
  });

  it('drops an already resolved panel read on invalidation and allows an authorized retry', async () => {
    let { app, requests, emitted, region, load } = createLoad();
    let first = load.fetch('alpha');
    requests[0].resolve({ id: 'old' });
    load.cancel();
    load.fail('alpha', new Error('Access expired'));
    await first;
    assert.equal(app.state.skeleton, null);
    assert.deepEqual(emitted, []);
    assert.equal(region.getAttribute('state'), 'failed');

    region.dispatchEvent(new CustomEvent('async-state-retry'));
    requests[1].resolve({ id: 'current' });
    await tick();
    assert.deepEqual(emitted.map(event => event.detail.id), ['current']);
    assert.equal(region.getAttribute('state'), 'idle');
  });

  it('ends the refresh notice on cancel and lets the same project load again at once', () => {
    let { requests, region, load } = createLoad({ graphOf: 'alpha' });
    load.fetch('alpha');
    assert.equal(region.getAttribute('state'), 'refreshing');
    load.cancel();
    assert.equal(region.getAttribute('state'), 'idle');
    load.fetch('alpha');
    assert.equal(requests.length, 2);
  });

  // A graph left in a hidden workspace published its late skeleton as the active project's: the other workspace's
  // tree and graph then showed it under the other project's tab.
  it('drops the answer of a hidden workspace after the user switched to another project', async () => {
    let { app, requests, emitted, load } = createLoad();
    load.fetch('alpha');
    app.activeProjectId = 'beta';
    app.state.skeleton = null;
    app.state.skeletonProjectId = 'beta';
    // The panel stays in the alpha workspace.
    load.projectId = () => 'alpha';
    requests[0].resolve({ id: 'alpha' });
    await tick();

    assert.deepEqual(emitted, []);
    assert.equal(app.state.skeleton, null);
    assert.equal(app.state.skeletonProjectId, 'beta');
  });

  it('shows refresh progress instead of the overlay when a drawn graph is reloaded', () => {
    let { region, overlay, load } = createLoad({ graphOf: 'alpha' });
    load.fetch('alpha');

    assert.deepEqual(overlay, []);
    assert.equal(region.getAttribute('state'), 'refreshing');
  });
});

describe('project graph metadata', () => {
  it('serves the graph and its stories panel with one request and separate copies', async () => {
    let urls = [];
    let release;
    globalThis.fetch = async (url) => {
      urls.push(url);
      await new Promise((resolve) => {
        release = resolve;
      });
      return new Response(JSON.stringify({ metadata: { stories: [] } }), {
        headers: {
          'Content-Type': 'application/json',
        },
      });
    };
    let graph = loadProjectGraphMetadata('alpha');
    let stories = loadProjectGraphMetadata('alpha');
    await tick();
    release();
    let [graphMetadata, storiesMetadata] = await Promise.all([
      graph,
      stories,
    ]);

    assert.deepEqual(urls, ['/api/project-graph-metadata?projectId=alpha']);
    assert.notEqual(graphMetadata, storiesMetadata);
    assert.deepEqual(graphMetadata.stories, []);
  });
});
