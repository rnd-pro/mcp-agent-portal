/**
 * Browser check of the Marketplace modes on an isolated fixture: the pane header switches between MCP servers and
 * skills, and only the chosen mode's section is shown. The skills section set its own display and so stayed visible
 * under the server list while it was hidden. The server toolbar keeps its height when the Custom tab hides the search.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';

const SETTLE_MS = 2500;

const shownSections = `(() => {
  let marketplace = document.querySelector('pg-workspace:not([hidden]) pg-marketplace');
  return [...(marketplace?.querySelectorAll('.mp-mode-section') || [])]
    .filter((section) => section.getBoundingClientRect().height > 0)
    .map((section) => (section.querySelector('.mp-tabs') ? 'servers' : 'skills'));
})()`;

let switchMode = (mode) => `(() => {
  let button = document.querySelector('pg-workspace:not([hidden]) pg-marketplace sn-section-header [data-mode="${mode}"]');
  button?.click();
  return Boolean(button);
})()`;

let toolbarHeightOn = (tab) => `(async () => {
  let marketplace = document.querySelector('pg-workspace:not([hidden]) pg-marketplace');
  marketplace.querySelector('.mp-tabs [data-tab="${tab}"]').click();
  await new Promise((resolve) => setTimeout(resolve, 300));
  return Math.round(marketplace.querySelector('.mp-toolbar').getBoundingClientRect().height * 10) / 10;
})()`;

let chromePath = findChrome();

describe('Marketplace modes in the browser', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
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

  it('shows one mode section at a time', async () => {
    await page.open(`${fixture.base}/#marketplace`, SETTLE_MS);
    assert.deepEqual(await page.evaluate(shownSections), ['servers']);

    assert.ok(await page.evaluate(switchMode('context')), 'no skills mode button in the pane header');
    await page.delay(300);
    assert.deepEqual(await page.evaluate(shownSections), ['skills']);

    assert.ok(await page.evaluate(switchMode('servers')), 'no servers mode button in the pane header');
    await page.delay(300);
    assert.deepEqual(await page.evaluate(shownSections), ['servers']);
  });

  it('keeps the server toolbar height on every tab', async () => {
    await page.open(`${fixture.base}/#marketplace`, SETTLE_MS);
    let installed = await page.evaluate(toolbarHeightOn('installed'));
    let custom = await page.evaluate(toolbarHeightOn('custom'));
    assert.ok(Math.abs(installed - custom) <= 0.5, `toolbar ${installed} px with the search field, ${custom} px without`);
  });
});
