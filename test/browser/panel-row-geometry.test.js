/**
 * D13 browser checks on an isolated fixture at 1119x718:
 * - a library list row without an icon starts its body at the row padding (the hidden icon and the empty prefix kept
 *   18 px plus the flex gap), and a row with an icon keeps its prefix;
 * - the ops panel names its event feed with a design-system pane header instead of the 29.5 px feed header;
 * - the Resource policy view renders its rows instead of an error.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';

const SETTLE_MS = 2500;
const TOLERANCE = 0.5;

const listRowOffsets = `(async () => {
  let rows = [
    { label: 'release-pipeline' },
    { label: 'release-pipeline', icon: 'route' },
  ].map((item) => {
    let row = document.createElement('sn-list-item');
    document.body.appendChild(row);
    row.setItem(item);
    return row;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  let offsets = rows.map((row) => {
    let item = row.querySelector('.sn-list-item');
    let style = getComputedStyle(item);
    let start = item.getBoundingClientRect().left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    return row.querySelector('.sn-list-item-body').getBoundingClientRect().left - start;
  });
  rows.forEach((row) => row.remove());
  return offsets;
})()`;

const opsHeaders = `(() => {
  let ops = document.querySelector('pg-workspace:not([hidden]) pg-ops-panel');
  let height = (element) => element ? element.getBoundingClientRect().height : null;
  let feedHeader = ops?.querySelector('.sn-event-feed-header');
  let level = document.createElement('div');
  level.style.blockSize = 'var(--sn-header-pane-min-height)';
  level.style.flex = 'none';
  ops?.append(level);
  let paneLevel = height(level);
  level.remove();
  return {
    found: Boolean(ops),
    paneHeader: height(ops?.querySelector('sn-section-header[level=pane]')),
    feedHeader: feedHeader && getComputedStyle(feedHeader).display !== 'none' ? height(feedHeader) : 0,
    paneLevel,
  };
})()`;

const policyState = `(() => {
  let policy = document.querySelector('pg-workspace:not([hidden]) pg-resource-policy');
  return {
    found: Boolean(policy),
    rows: policy ? policy.querySelectorAll('pg-policy-row').length : 0,
    text: (policy?.textContent || '').replace(/\\s+/g, ' ').trim(),
  };
})()`;

let chromePath = findChrome();

describe('D13 panel rows and headers in the browser', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
  let fixture;
  let browser;
  let page;

  before(async () => {
    fixture = await startPortalFixture();
    browser = await launchChrome(chromePath);
    page = browser.page;
    await page.viewport(1119, 718);
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
  });

  it('starts a list row body at the row padding when the row has no prefix', async () => {
    await page.open(`${fixture.base}/#workflows`, SETTLE_MS);
    let [plain, withIcon] = await page.evaluate(listRowOffsets);
    assert.ok(Math.abs(plain) <= TOLERANCE, `body offset ${plain} px without a prefix`);
    assert.ok(withIcon > 16, `body offset ${withIcon} px with an icon`);
  });

  it('names the ops event feed with a pane header', async () => {
    await page.open(`${fixture.base}/#monitor`, SETTLE_MS);
    let headers = await page.evaluate(opsHeaders);
    assert.ok(headers.found, 'no ops panel in the monitor view');
    assert.equal(headers.feedHeader, 0, `the feed header is shown (${headers.feedHeader} px)`);
    assert.ok(Math.abs(headers.paneHeader - headers.paneLevel) <= TOLERANCE, `ops pane header ${headers.paneHeader} px, level ${headers.paneLevel} px`);
  });

  it('renders the Resource policy rows', async () => {
    await page.open(`${fixture.base}/#resource-groups?view=policy`, SETTLE_MS);
    let policy = await page.evaluate(policyState);
    assert.ok(policy.found, 'no resource policy panel');
    assert.doesNotMatch(policy.text, /Illegal constructor|unavailable/i);
    assert.ok(policy.rows > 0, `no policy rows: ${policy.text.slice(0, 200)}`);
  });
});
