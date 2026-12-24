// Browser scenarios of the dependency graph on an isolated fixture. The windowed protocol shares one tree reader between
// the router and the graph; without it their two requests are independent and may be answered in either order.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { findChrome, launchChrome } from './chrome.js';
import { startPortalFixture } from './portal-fixture.js';

const WAIT_MS = 15_000;
// Page time in which a late answer could still start another request.
const QUIET_MS = 500;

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
    flat: shown(graph?.querySelector('canvas-graph')) && graph.querySelector('canvas-graph').graphDB.nodes.size > 0
      && !shown(graph.querySelector('sn-loading-overlay')),
    cluster: Boolean(graph?.querySelector('canvas-graph').graphDB?.nodes.has('cluster:core')),
    newFile: Boolean(tree?.textContent.includes('added-later.js')),
    edges: (graph?._editor?.getNodes() ?? []).some((node) => node.getInnerEditor?.().getConnections().length > 0),
    state: region?.getAttribute('state') ?? null,
    error: shown(region) && region.textContent.includes('browser check: injected failure'),
  };
})()`;

const clickRetry = `[...document.querySelectorAll('pg-workspace:not([hidden]) .pcb-load-state .sn-async-retry')]
  .find((button) => button.checkVisibility()).click()`;

const METADATA = {
  clusters: [
    {
      id: 'core',
      label: 'Core',
      paths: ['src/**'],
    },
  ],
  stories: [
    {
      id: 'tour',
      label: 'Tour',
      beats: [
        {
          label: 'Start',
          clusterId: 'core',
        },
      ],
    },
  ],
};

const inGraph = (action) => `(() => {
  let workspace = document.querySelector('pg-workspace:not([hidden])');
  let graph = workspace.querySelector('pg-dep-graph');
  ${action}
})()`;

const clickMode = inGraph('graph.querySelector(\'[data-action="view-mode"]\').click();');
const showNextBeat = inGraph('workspace.querySelector(\'pg-graph-flows\').ref.nextBtn.click();');
const saveMetadata = inGraph(`graph._openGraphMetadataEditor();
  graph.querySelector('.pcb-metadata-dialog textarea').value = ${JSON.stringify(JSON.stringify(METADATA))};
  graph.querySelector('[data-action="save-graph-metadata"]').click();`);

let chromePath = findChrome();

let wantsImports = (payload) => payload?.name === 'get_skeleton' && Boolean(payload.arguments?.include?.includes('imports'));

/** @param {{ cycle: boolean }} options `cycle` runs the windowed protocol of isolated profiles */
export function testGraphRecovery({ cycle }) {
  describe(`dependency graph in the browser, ${cycle ? 'windowed protocol' : 'installed mode'}`, { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
    let previousCycle = process.env.PORTAL_UI_CYCLE;
    let fixture;
    let browser;
    let page;
    /** @type {(payload: any) => Promise<void> | void} */
    let beforeAnswer = () => {};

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

    /** @param {number} opened sockets the page had opened before */
    async function waitForSocket(opened) {
      for (let deadline = Date.now() + WAIT_MS; Date.now() < deadline;) {
        if (await page.evaluate(`window.__sockets.slice(${opened}).some((socket) => socket.readyState === WebSocket.OPEN)`)) return;
        await page.delay(50);
      }
      assert.fail('no socket was opened again');
    }

    let goTo = (section, projectId) => page.evaluate(`location.hash = '#${section}?project=${projectId}'`);

    before(async () => {
      process.env.PORTAL_UI_CYCLE = cycle ? '1' : '0';
      fixture = await startPortalFixture({
        twoProjects: true,
        beforeAnswer: (payload) => beforeAnswer(payload),
      });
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
      await waitForPanels({ state: 'idle', tree: true, graph: true, edges: true }, 'retry');
      assert.equal(importsRequests, 2);
      await page.resetIntercept();

      await goTo('graph', secondProjectId);
      await waitForPanels({ project: secondProjectId, state: 'idle', tree: true, graph: true, edges: true }, 'other project');
      await goTo('graph', projectId);
      await waitForPanels({ project: projectId, state: 'idle', tree: true, graph: true, edges: true }, 'back');
    });

    it('announces the tree once when the graph is visible on opening and on reconnect', async () => {
      await page.open('about:blank', 50);
      await page.open(`${fixture.base}/#graph?project=${fixture.projectId}`, 0);
      await waitForPanels({ state: 'idle', tree: true, graph: true, edges: true }, 'graph');
      assert.deepEqual(await page.evaluate('window.__treeEvents'), ['skeleton-loaded']);

      let opened = await page.evaluate('window.__sockets.length');
      await page.evaluate('window.__treeEvents = []; window.__sockets.forEach((socket) => socket.close())');
      if (cycle) await waitForPanels({ tree: false, graph: false }, 'disconnected');
      await waitForSocket(opened);
      await waitForPanels({ state: 'idle', tree: true, graph: true, edges: true }, 'reconnected');
      assert.deepEqual(await page.evaluate('window.__treeEvents'), cycle ? ['skeleton-cleared', 'skeleton-loaded'] : []);
    });

    let returnToGraph = async (query = '') => {
      await page.open('about:blank', 50);
      await page.open(`${fixture.base}/#graph?project=${fixture.projectId}${query}`, 0);
      let drawn = {
        project: fixture.projectId,
        state: 'idle',
        tree: true,
        [query ? 'flat' : 'graph']: true,
      };
      await waitForPanels(drawn, 'opened');
      await goTo('graph', fixture.secondProjectId);
      await waitForPanels({ project: fixture.secondProjectId, state: 'idle', tree: true }, 'other project');
      await page.evaluate(`location.hash = '#graph?project=${fixture.projectId}${query}'`);
      await waitForPanels(drawn, 'returned');
      await page.delay(QUIET_MS);
    };

    // After the return the drawn graph is kept while the shared tree may be compact again.
    it('redraws after a project switch: the mode button', async () => {
      await returnToGraph();
      await page.evaluate(clickMode);
      await waitForPanels({ state: 'idle', flat: true }, 'flat');
      await page.evaluate(clickMode);
      await waitForPanels({ state: 'idle', graph: true, edges: true }, 'tree');
    });

    it('redraws after a project switch: another mode in the address', async () => {
      await returnToGraph();
      await page.evaluate(`location.hash = '#graph?project=${fixture.projectId}&mode=flat'`);
      await waitForPanels({ state: 'idle', flat: true }, 'flat');
    });

    it('redraws after a project switch: saved graph metadata', async () => {
      await returnToGraph('&mode=flat');
      await waitForPanels({ cluster: false }, 'no clusters yet');
      await page.evaluate(saveMetadata);
      await waitForPanels({ state: 'idle', flat: true, cluster: true }, 'saved metadata');
    });

    it('redraws after a project switch: a cluster opened from tree mode', async () => {
      let saved = await fetch(`${fixture.base}/api/project-graph-metadata`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({
          projectId: fixture.projectId,
          metadata: METADATA,
        }),
      });
      assert.equal(saved.status, 200);
      await returnToGraph();
      await waitForPanels({ cluster: false }, 'tree mode');
      await page.evaluate(showNextBeat);
      await waitForPanels({ state: 'idle', flat: true, cluster: true }, 'opened cluster');
    });

    it('shows a file added while another project was open, although the first imports request still runs', async () => {
      let first = Promise.withResolvers();
      let second = Promise.withResolvers();
      let added = path.join(fixture.projectDir, 'added-later.js');
      let importsRequested = false;
      let gate = null;
      beforeAnswer = (payload) => {
        if (payload?.name !== 'get_skeleton' || payload.arguments.path !== fixture.projectDir) return;
        if (gate) return gate.promise;
        if (!wantsImports(payload)) return;
        importsRequested = true;
        return first.promise;
      };
      try {
        await page.open('about:blank', 50);
        await page.open(`${fixture.base}/#graph?project=${fixture.projectId}`, 0);
        await waitForPanels({ project: fixture.projectId, tree: true, newFile: false }, 'opened');
        for (let deadline = Date.now() + WAIT_MS; !importsRequested && Date.now() < deadline;) await page.delay(20);
        await goTo('graph', fixture.secondProjectId);
        await waitForPanels({ project: fixture.secondProjectId, tree: true, graph: true }, 'other project');
        fs.writeFileSync(added, 'export {};\n');
        gate = second;
        await goTo('graph', fixture.projectId);
        await page.delay(QUIET_MS);
        first.resolve();
        await page.delay(QUIET_MS);
        second.resolve();
        await waitForPanels({ project: fixture.projectId, state: 'idle', tree: true, newFile: true, graph: true, edges: true }, 'returned');
      } finally {
        first.resolve();
        second.resolve();
        beforeAnswer = () => {};
        fs.rmSync(added, { force: true });
      }
    });

    // The shared reader sends the imports request only after the compact answer, so only independent requests can race.
    for (let [name, first, drawnBetween] of [
      ['compact first', 'compact', false],
      ['imports first, compact after the graph is drawn', 'imports', true],
      ['imports first, compact right after it', 'imports', false],
    ]) {
      it(`ends with edges after one imports request: ${name}`, { skip: cycle && 'one shared reader' }, async () => {
        let gates = {
          compact: Promise.withResolvers(),
          imports: Promise.withResolvers(),
        };
        let importsRequests = 0;
        beforeAnswer = (payload) => {
          if (payload?.name !== 'get_skeleton') return;
          if (!wantsImports(payload)) return gates.compact.promise;
          importsRequests += 1;
          return gates.imports.promise;
        };
        try {
          await page.open('about:blank', 50);
          await page.open(`${fixture.base}/#graph?project=${fixture.projectId}`, 0);
          for (let deadline = Date.now() + WAIT_MS; !importsRequests && Date.now() < deadline;) await page.delay(20);
          gates[first].resolve();
          if (first === 'compact') await waitForPanels({ tree: true, graph: false }, 'tree before the graph');
          if (drawnBetween) await waitForPanels({ tree: true, graph: true, edges: true }, 'graph before the compact answer');
          gates.compact.resolve();
          gates.imports.resolve();
          await page.delay(QUIET_MS);
          await waitForPanels({ state: 'idle', tree: true, graph: true, edges: true }, 'both answers');
          assert.equal(importsRequests, 1);

          await goTo('explorer', fixture.projectId);
          await waitForPanels({ tree: true, graph: false }, 'explorer');
          await goTo('graph', fixture.projectId);
          await waitForPanels({ state: 'idle', tree: true, graph: true, edges: true }, 'graph reopened');
          await page.delay(QUIET_MS);
          assert.equal(importsRequests, 1, 'the loaded imports are reused');
        } finally {
          gates.compact.resolve();
          gates.imports.resolve();
          beforeAnswer = () => {};
        }
      });
    }
  });
}
