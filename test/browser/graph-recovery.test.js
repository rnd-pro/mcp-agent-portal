/**
 * Browser check of the dependency graph on an isolated fixture with the windowed protocol: a failed imports request
 * keeps the loaded file tree, shows its error and recovers through Retry; the graph and the tree return after a
 * project switch; a visible graph and the router announce a shared tree once, on opening and after a reconnect.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';

const WAIT_MS = 15_000;

const recordPage = `(() => {
  window.__sockets = [];
  window.WebSocket = class extends window.WebSocket {
    constructor(...args) {
      super(...args);
      window.__sockets.push(this);
    }
  };
  window.__treeEvents = [];
  let dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (event) {
    if (['skeleton-loaded', 'skeleton-cleared'].includes(event.type)) window.__treeEvents.push(event.type);
    return dispatch.call(this, event);
  };
})();`;

const readPanels = `(() => {
  let workspace = document.querySelector('pg-workspace:not([hidden])');
  let shown = (element) => Boolean(element?.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
  let tree = workspace?.querySelector('pg-file-tree sn-tree-panel');
  let graph = workspace?.querySelector('pg-dep-graph');
  let region = graph?.querySelector('.pcb-load-state');
  return {
    project: workspace?.getAttribute('project-id'),
    tree: shown(tree) && tree.textContent.includes('README.md'),
    graph: shown(graph?.querySelector('node-canvas graph-node')) && !shown(graph.querySelector('sn-loading-overlay')),
    state: region?.getAttribute('state') ?? null,
    error: shown(region) && region.textContent.includes('browser check: injected failure'),
  };
})()`;

const clickRetry = `[...document.querySelectorAll('pg-workspace:not([hidden]) .pcb-load-state .sn-async-retry')]
  .find((button) => button.checkVisibility()).click()`;

let chromePath = findChrome();

describe('dependency graph recovery in the browser', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
  let previousCycle = process.env.PORTAL_UI_CYCLE;
  let fixture;
  let browser;
  let page;

  /**
   * @param {Object} expected
   * @param {string} label
   */
  async function waitForPanels(expected, label) {
    let seen;
    for (let deadline = Date.now() + WAIT_MS; Date.now() < deadline;) {
      seen = await page.evaluate(readPanels);
      if (Object.entries(expected).every(([key, value]) => seen[key] === value)) return;
      await page.delay(50);
    }
    assert.fail(`${label}: expected ${JSON.stringify(expected)}, seen ${JSON.stringify(seen)}`);
  }

  let goTo = (section, projectId) => page.evaluate(`location.hash = '#${section}?project=${projectId}'`);

  before(async () => {
    process.env.PORTAL_UI_CYCLE = '1';
    fixture = await startPortalFixture({ twoProjects: true });
    browser = await launchChrome(chromePath);
    page = browser.page;
    await page.viewport(1440, 900);
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: recordPage });
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
    if (previousCycle === undefined) delete process.env.PORTAL_UI_CYCLE;
    else process.env.PORTAL_UI_CYCLE = previousCycle;
  });

  it('keeps the tree when the imports request fails, retries, and returns after a project switch', async () => {
    let { projectId, secondProjectId } = fixture;
    await page.open(`${fixture.base}/#explorer?project=${projectId}`, 0);
    await waitForPanels({ project: projectId, tree: true }, 'explorer');

    let importsRequests = 0;
    await page.intercept(['*/api/mcp-call*'], ({ postData = '' }) => {
      if (!postData.includes('"include":["imports"]')) return 'continue';
      importsRequests += 1;
      return importsRequests === 1 ? 'fail' : 'continue';
    });
    await goTo('graph', projectId);
    await waitForPanels({ state: 'failed', error: true, tree: true, graph: false }, 'failed imports');
    assert.equal(importsRequests, 1);
    assert.equal((await page.evaluate('window.__treeEvents')).includes('skeleton-cleared'), false);

    await page.evaluate(clickRetry);
    await waitForPanels({ state: 'idle', tree: true, graph: true }, 'retry');
    assert.equal(importsRequests, 2);
    await page.resetIntercept();

    await goTo('graph', secondProjectId);
    await waitForPanels({ project: secondProjectId, state: 'idle', tree: true, graph: true }, 'other project');
    await goTo('graph', projectId);
    await waitForPanels({ project: projectId, state: 'idle', tree: true, graph: true }, 'back');
  });

  it('announces the tree once when the graph is visible on opening and on reconnect', async () => {
    await page.open('about:blank', 50);
    await page.open(`${fixture.base}/#graph?project=${fixture.projectId}`, 0);
    await waitForPanels({ state: 'idle', tree: true, graph: true }, 'graph');
    assert.deepEqual(await page.evaluate('window.__treeEvents'), ['skeleton-loaded']);

    await page.evaluate('window.__treeEvents = []; window.__sockets.forEach((socket) => socket.close())');
    await waitForPanels({ tree: false, graph: false }, 'disconnected');
    await waitForPanels({ state: 'idle', tree: true, graph: true }, 'reconnected');
    assert.deepEqual(await page.evaluate('window.__treeEvents'), ['skeleton-cleared', 'skeleton-loaded']);
  });
});
