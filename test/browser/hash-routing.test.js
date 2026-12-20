/**
 * Browser check of the shell hash routing on an isolated fixture: a Home tool link that carries a project opens Home
 * in one routing pass, without reopening a hidden project tab, and an Explorer deep link selects its file once.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';

const SETTLE_MS = 2500;
const ROUTE_SETTLE_MS = 1500;

const countRouteFileSelections = `(() => {
  window.__routeFileSelections = [];
  let dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (event) {
    if (event.type === 'file-selected' && event.detail?.fromRoute) window.__routeFileSelections.push(event.detail.path);
    return dispatch.call(this, event);
  };
})();`;

let chromePath = findChrome();

describe('shell hash routing in the browser', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
  let fixture;
  let browser;
  let page;

  /**
   * @param {string} route
   * @param {Object} body
   */
  let post = async (route, body) => (await fetch(`${fixture.base}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify(body),
  })).json();

  let openProjectIds = async () => (await (await fetch(`${fixture.base}/api/projects/history`)).json()).activeIds || [];

  before(async () => {
    fixture = await startPortalFixture();
    browser = await launchChrome(chromePath);
    page = browser.page;
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
  });

  it('selects the file of an Explorer deep link once', async () => {
    let script = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: countRouteFileSelections });
    await page.open('about:blank', 50);
    await page.open(`${fixture.base}/#explorer/src/index.js?project=${fixture.projectId}`, SETTLE_MS);
    let selections = await page.evaluate('window.__routeFileSelections');
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier });

    assert.deepEqual(selections, ['src/index.js']);
  });

  it('opens a Home tool link that carries a project on Home in one pass and keeps a hidden project hidden', async () => {
    await page.open('about:blank', 50);
    await page.open(`${fixture.base}/#dashboard`, SETTLE_MS);
    await post('/api/projects/close', { id: fixture.projectId });
    assert.equal((await openProjectIds()).includes(fixture.projectId), false);

    let seen = await page.evaluate(`(async () => {
      let hashes = [];
      window.addEventListener('hashchange', () => hashes.push(location.hash));
      location.hash = '#tool-explorer?project=${fixture.projectId}';
      await new Promise((resolve) => setTimeout(resolve, ${ROUTE_SETTLE_MS}));
      return { hashes, hash: location.hash };
    })()`);

    // One pass: every hashchange listener routes once, on the Home route; the hidden project tab stays hidden.
    assert.deepEqual({
      ...seen,
      projectHidden: !(await openProjectIds()).includes(fixture.projectId),
    }, {
      hashes: [
        '#tool-explorer',
      ],
      hash: '#tool-explorer',
      projectHidden: true,
    });
  });
});
