/**
 * Browser check of the header levels on an isolated fixture: Changes, Explorer, Workflow Board, the tasks and tools
 * views (Active Tasks, Tool Explorer, Pipelines, Skills with its metadata pane, Peer Review, Topology, Runtime),
 * Marketplace and Workflows at 829x718 and 1119x718. Adjacent pane headers end on one line (0.5 px), the Changes list
 * and detail headers keep their geometry with and without a selection, no pane header repeats its panel title, and
 * pane headers keep their geometry while the view's data request is held (loading) or answered with 500 (error). In
 * the views marked everyPanelHeader each shown panel opens with a pane, list-detail or tree header.
 * Geometry only, no screenshots.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findChrome, launchChrome } from './support/chrome.js';
import { paneHeaderProbe, visiblePanelsProbe } from './support/header-probe.js';
import { startPortalFixture } from './support/portal-fixture.js';

const SIZES = [
  [829, 718],
  [1119, 718],
];
const SETTLE_MS = 2500;
const TOLERANCE = 0.5;

const selectFirstChange = `(() => {
  let item = document.querySelector('pg-workspace:not([hidden]) pg-git-changes pg-git-change-item sn-list-item .sn-list-item');
  item?.click();
  return Boolean(item);
})()`;

let chromePath = findChrome();

/**
 * @param {any[]} headers
 * @param {string} label
 */
function assertAligned(headers, label) {
  let rows = new Map();
  for (let header of headers.filter((item) => item.align && item.atPaneTop)) {
    let row = Math.round(header.top);
    rows.set(row, [...(rows.get(row) || []), header]);
  }
  for (let row of rows.values()) {
    let bottoms = row.map((header) => header.bottom);
    assert.ok(Math.max(...bottoms) - Math.min(...bottoms) <= TOLERANCE, `${label}: pane header bottoms differ ${JSON.stringify(row.map(({ key, bottom }) => ({ key, bottom })))}`);
  }
}

/**
 * @param {any[]} headers
 * @param {string} label
 */
function assertNoRepeatedTitle(headers, label) {
  for (let header of headers) {
    if (!header.title || !header.panelTitle) continue;
    assert.notEqual(header.title.toLowerCase(), header.panelTitle.toLowerCase(), `${label}: ${header.key} repeats the panel title`);
  }
}

/**
 * @param {any[]} reference
 * @param {any[]} headers
 * @param {string} label
 */
function assertSameGeometry(reference, headers, label) {
  for (let header of headers) {
    let match = reference.find((item) => item.key === header.key);
    if (!match) continue;
    // A strip that wraps its content (the board controls) may grow with its data; it must still start in place.
    if (header.align) {
      assert.ok(Math.abs(match.height - header.height) <= TOLERANCE, `${label}: ${header.key} height ${header.height}, populated ${match.height}`);
    }
    assert.ok(Math.abs(match.top - header.top) <= TOLERANCE, `${label}: ${header.key} top ${header.top}, populated ${match.top}`);
  }
}

describe('pane header geometry in the browser', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
  let fixture;
  let browser;
  let page;
  let views;

  before(async () => {
    fixture = await startPortalFixture();
    browser = await launchChrome(chromePath);
    page = browser.page;
    let project = `project=${fixture.projectId}`;
    views = [
      {
        name: 'Changes',
        url: `${fixture.base}/#changes?${project}`,
        requests: ['*/api/git/changes*'],
        select: selectFirstChange,
      },
      {
        name: 'Explorer',
        url: `${fixture.base}/#explorer/src/index.js?${project}`,
        requests: ['*/api/skeleton*', '*/api/mcp-call*'],
      },
      {
        name: 'Workflow Board',
        url: `${fixture.base}/#workflow-board?${project}`,
        requests: ['*/api/workflow-board?*', '*/api/workflow-board'],
      },
      {
        name: 'Active Tasks',
        url: `${fixture.base}/#orchestration?${project}`,
        requests: ['*/api/projects*'],
      },
      {
        name: 'Tool Explorer',
        url: `${fixture.base}/#tool-explorer`,
        requests: ['*/api/instances*'],
      },
      {
        name: 'Pipelines',
        url: `${fixture.base}/#pipelines`,
        requests: ['*/api/mcp-call*'],
      },
      {
        name: 'Skills',
        url: `${fixture.base}/#skills`,
        everyPanelHeader: true,
        requests: ['*/api/agent-portal/tree*', '*/api/agent-portal/open-library/tree*'],
      },
      {
        name: 'Peer Review',
        url: `${fixture.base}/#peer-review`,
        requests: ['*/api/mcp-call*'],
      },
      {
        name: 'Topology',
        url: `${fixture.base}/#topology`,
        requests: ['*/api/instances*'],
      },
      {
        name: 'Runtime',
        url: `${fixture.base}/#runtime`,
        requests: ['*/api/runtime*'],
      },
      {
        name: 'Marketplace',
        url: `${fixture.base}/#marketplace`,
        everyPanelHeader: true,
        requests: ['*/api/marketplace*'],
      },
      {
        name: 'Workflows',
        url: `${fixture.base}/#workflows`,
        everyPanelHeader: true,
        requests: ['*/api/mcp-call*'],
      },
    ];
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
  });

  async function measure(url) {
    await page.open('about:blank', 50);
    await page.open(url, SETTLE_MS);
    return page.evaluate(paneHeaderProbe);
  }

  for (let viewName of ['Changes', 'Explorer', 'Workflow Board', 'Active Tasks', 'Tool Explorer', 'Pipelines', 'Skills', 'Peer Review', 'Topology', 'Runtime', 'Marketplace', 'Workflows']) {
    it(`${viewName}: aligned pane headers, no repeated titles, same geometry while loading and on error`, async () => {
      let view = views.find((item) => item.name === viewName);
      for (let [width, height] of SIZES) {
        let label = `${view.name} ${width}x${height}`;
        await page.viewport(width, height);
        let populated = await measure(view.url);
        assert.ok(populated.length > 0, `${label}: no pane header found`);
        assertAligned(populated, label);
        assertNoRepeatedTitle(populated, label);
        if (view.everyPanelHeader) {
          for (let panel of await page.evaluate(visiblePanelsProbe)) {
            assert.ok(populated.some((header) => header.panel === panel), `${label}: ${panel} has no pane header`);
          }
        }

        if (view.select) {
          assert.ok(await page.evaluate(view.select), `${label}: nothing to select`);
          await page.delay(1500);
          let selected = await page.evaluate(paneHeaderProbe);
          assertAligned(selected, `${label} selected`);
          assertSameGeometry(populated, selected, `${label} selected`);
        }

        for (let state of ['hold', 'fail']) {
          await page.intercept(view.requests, (request) => (request.method === 'GET' ? state : 'continue'));
          let headers = await measure(view.url);
          await page.resetIntercept();
          let stateLabel = `${label} ${state === 'hold' ? 'loading' : 'error'}`;
          assertAligned(headers, stateLabel);
          assertSameGeometry(populated, headers, stateLabel);
        }
      }
    });
  }
});
