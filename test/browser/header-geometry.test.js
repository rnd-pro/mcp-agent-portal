/**
 * Browser check of the header levels on an isolated fixture: Changes, Explorer, Workflow Board, the tasks and tools
 * views (Active Tasks, Tool Explorer, Pipelines, Skills with its metadata pane, Peer Review, Topology, Runtime),
 * Marketplace and Workflows at 829x718 and 1119x718. Adjacent pane headers end on one line (0.5 px), the Changes list
 * and detail headers keep their geometry with and without a selection, no pane header repeats its panel title, and
 * pane headers keep their geometry while the view's data request is held (loading) or answered with 500 (error). In
 * the views marked everyPanelHeader each shown panel opens with a pane, list-detail or tree header.
 * A state counts only once its request is held or failed and the panel shows it (`shown`). Active Tasks and Peer Review
 * have no loading or error display and no load request of their own: there only the shell's requests are held or failed.
 * Geometry only, no screenshots.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findChrome, launchChrome } from './support/chrome.js';
import { paneHeaderProbe, visiblePanelsProbe } from './support/header-probe.js';
import { startPortalFixture } from './support/portal-fixture.js';
import { trackPage } from './support/settled-page.js';

const SIZES = [
  [829, 718],
  [1119, 718],
];
// Page time in which a late change still counts; idle time is skipped, see support/settled-page.js.
const LOAD_WINDOW_MS = 2500;
const SELECT_WINDOW_MS = 1500;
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
  let tracker;
  let views;

  before(async () => {
    fixture = await startPortalFixture();
    browser = await launchChrome(chromePath);
    page = browser.page;
    tracker = await trackPage(page);
    let project = `project=${fixture.projectId}`;
    views = [
      {
        name: 'Changes',
        url: `${fixture.base}/#changes?${project}`,
        requests: ['*/api/git/changes*'],
        select: selectFirstChange,
        selected: {
          'sn-async-state.change-detail[state="ready"]': '',
        },
        shown: {
          hold: {
            'pg-git-changes sn-async-state[state="loading"]': '',
          },
          fail: {
            'pg-git-changes sn-async-state[state="failed"]': '',
          },
        },
      },
      {
        name: 'Explorer',
        url: `${fixture.base}/#explorer/src/index.js?${project}`,
        requests: ['*/api/skeleton*', '*/api/mcp-call*'],
        method: 'POST',
        // The code header belongs to the open file.
        headerless: [
          'hold',
          'fail',
        ],
        shown: {
          hold: {
            'pg-file-tree sn-async-state[state="loading"]': '',
            'pg-code-viewer sn-async-state[state="loading"]': '',
          },
          fail: {
            'pg-file-tree sn-async-state[state="failed"]': '',
          },
        },
      },
      {
        name: 'Workflow Board',
        url: `${fixture.base}/#workflow-board?${project}`,
        requests: ['*/api/workflow-board?*', '*/api/workflow-board'],
        shown: {
          hold: {
            'pg-workflow-board sn-async-state[state="loading"]': '',
          },
          fail: {
            'pg-workflow-board sn-async-state[state="failed"]': '',
          },
        },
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
        shown: {
          hold: {
            'pg-tool-explorer': 'Loading...',
          },
          fail: {
            'pg-tool-explorer': 'Failed to load servers',
          },
        },
      },
      {
        name: 'Pipelines',
        url: `${fixture.base}/#pipelines`,
        requests: ['*/api/mcp-call*'],
        method: 'POST',
        shown: {
          hold: {
            'pg-pipeline-mgr': 'Loading...',
          },
          fail: {
            'pg-pipeline-mgr': 'injected failure',
          },
        },
      },
      {
        name: 'Skills',
        url: `${fixture.base}/#skills`,
        everyPanelHeader: true,
        requests: ['*/api/agent-portal/tree*', '*/api/agent-portal/open-library/tree*'],
        shown: {
          hold: {
            'pg-agent-portal-tree': 'Loading .agent-portal...',
            'pg-agent-portal-library': 'Loading Open Library...',
          },
          fail: {
            'pg-agent-portal-tree': 'injected failure',
            'pg-agent-portal-library': 'injected failure',
          },
        },
      },
      {
        name: 'Peer Review',
        url: `${fixture.base}/#peer-review`,
        requests: ['*/api/mcp-call*'],
        method: 'POST',
      },
      {
        name: 'Topology',
        url: `${fixture.base}/#topology`,
        requests: ['*/api/instances*'],
        shown: {
          hold: {
            'topology-panel': 'No rows',
          },
          fail: {
            'topology-panel': 'No answer',
          },
        },
      },
      {
        name: 'Runtime',
        url: `${fixture.base}/#runtime`,
        requests: ['*/api/runtime*'],
        shown: {
          hold: {
            'pg-runtime-control': 'Loading runtime status...',
          },
          fail: {
            'pg-runtime-control': 'Some runtime data is unavailable',
          },
        },
      },
      {
        name: 'Marketplace',
        url: `${fixture.base}/#marketplace`,
        everyPanelHeader: true,
        requests: ['*/api/marketplace*'],
        shown: {
          hold: {
            'pg-marketplace': 'Installed (0)',
          },
          fail: {
            'pg-marketplace': 'Failed to load MCP servers',
          },
        },
      },
      {
        name: 'Workflows',
        url: `${fixture.base}/#workflows`,
        everyPanelHeader: true,
        requests: ['*/api/mcp-call*'],
        method: 'POST',
        shown: {
          hold: {
            'pg-workflow-explorer': 'Loading...',
          },
          fail: {
            'pg-workflow-explorer': 'injected failure',
          },
        },
      },
    ];
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
  });

  /**
   * @param {string} url
   * @param {string} label
   * @param {{ shown?: Record<string, string>, routed?: Set<string> }} [state] what proves that the state to measure is on screen
   */
  async function measure(url, label, state = {}) {
    await tracker.open(url);
    return tracker.settle({
      ...state,
      read: paneHeaderProbe,
      windowMs: LOAD_WINDOW_MS,
      label,
    });
  }

  for (let viewName of ['Changes', 'Explorer', 'Workflow Board', 'Active Tasks', 'Tool Explorer', 'Pipelines', 'Skills', 'Peer Review', 'Topology', 'Runtime', 'Marketplace', 'Workflows']) {
    it(`${viewName}: aligned pane headers, no repeated titles, same geometry while loading and on error`, async () => {
      let view = views.find((item) => item.name === viewName);
      for (let [width, height] of SIZES) {
        let label = `${view.name} ${width}x${height}`;
        await page.viewport(width, height);
        let populated = await measure(view.url, label);
        assert.ok(populated.length > 0, `${label}: no pane header found`);
        assertAligned(populated, label);
        assertNoRepeatedTitle(populated, label);
        if (view.everyPanelHeader) {
          for (let panel of await page.evaluate(visiblePanelsProbe)) {
            assert.ok(populated.some((header) => header.panel === panel), `${label}: ${panel} has no pane header`);
          }
        }

        if (view.select) {
          let since = await tracker.now();
          assert.ok(await page.evaluate(view.select), `${label}: nothing to select`);
          let selected = await tracker.settle({
            read: paneHeaderProbe,
            windowMs: SELECT_WINDOW_MS,
            since,
            shown: view.selected,
            label: `${label} selected`,
          });
          assertAligned(selected, `${label} selected`);
          assertSameGeometry(populated, selected, `${label} selected`);
        }

        for (let state of ['hold', 'fail']) {
          let stateLabel = `${label} ${state === 'hold' ? 'loading' : 'error'}`;
          await page.intercept(view.requests, (request) => (request.method === (view.method ?? 'GET') ? state : 'continue'));
          let headers;
          try {
            headers = await measure(view.url, stateLabel, {
              shown: view.shown?.[state],
              routed: state === 'hold' ? page.held : page.failed,
            });
          } finally {
            await page.resetIntercept();
          }
          assert.equal(headers.length > 0, !view.headerless?.includes(state), `${stateLabel}: pane headers found: ${headers.length}`);
          assertAligned(headers, stateLabel);
          assertSameGeometry(populated, headers, stateLabel);
        }
      }
    });
  }
});
