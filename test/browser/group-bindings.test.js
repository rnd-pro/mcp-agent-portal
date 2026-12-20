import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { assignCloudAgent, createGroup, listGroups } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { pluginServices } from '../../src/node/plugins/plugin-services.js';
import { updateConfig } from '../../src/node/config-store.js';
import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';

const AGENT = 'fixture-agent';
const chromePath = findChrome();

function provideDirectory() {
  let doc = id => 'https://docs.google.com/document/d/' + id + '/edit';
  let catalog = [
    'agents/' + AGENT + '.md', doc('agent-fixture-000001'), '---',
    'name: Fixture', 'description: Fixture agent', 'resource_group: group-alpha', '---',
  ].join('\n');
  updateConfig(config => {
    config.agentPortal = {
      ...config.agentPortal,
      teamMemory: { entryPoint: doc('fixture-entry-000001'), metadataCatalog: doc('fixture-catalog-0001') },
    };
  });
  return pluginServices.provide('googleWorkspace', {
    permissions: { agents: { drive: 'read' } },
    account: { getAccessToken: async () => 'fixture' },
    fetch: async url => new Response(url.includes('/export?') ? catalog : JSON.stringify({ version: '1' })),
  });
}

let selectGroup = (name) => `(() => {
  let tab = document.querySelector('pg-group-manager .gm-group-tabs button[value="${name}"]');
  tab?.click();
  return Boolean(tab);
})()`;

let groupAgentRoles = `(() => [...document.querySelectorAll('pg-group-manager .gm-agent-card')]
  .filter((card) => card.dataset.agentSlug === '${AGENT}')
  .map((card) => card.dataset.agentGroup))()`;

let moveAgentToAudit = `(() => {
  let manager = document.querySelector('pg-group-manager');
  let card = manager?.querySelector('.gm-agent-card[data-agent-slug="${AGENT}"]');
  let target = manager?.querySelector('.gm-agent-list[data-agent-drop-group="audit"]');
  if (!card || !target) return false;
  let transfer = new DataTransfer();
  card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
  target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  return true;
})()`;

describe('GroupManager independent cloud assignments in the browser', {
  skip: chromePath ? false : 'no local Chrome, set CHROME_PATH',
}, () => {
  let fixture;
  let browser;
  let page;
  let withdraw;

  async function until(check, message) {
    let deadline = Date.now() + 8000;
    while (!await check()) {
      if (Date.now() >= deadline) assert.fail(message);
      await page.delay(50);
    }
  }

  async function expectRole(name, role) {
    assert.ok(await page.evaluate(selectGroup(name)), 'Missing group ' + name);
    assert.deepEqual(await page.evaluate(groupAgentRoles), [role]);
  }

  before(async () => {
    for (let name of ['group-alpha', 'group-beta']) {
      createGroup(process.cwd(), { name, roles: { subagent: {} } });
    }
    assignCloudAgent(process.cwd(), AGENT, 'group-alpha', 'execute');
    fixture = await startPortalFixture();
    withdraw = provideDirectory();
    browser = await launchChrome(chromePath);
    page = browser.page;
  });

  after(async () => {
    withdraw?.();
    await browser?.close();
    await fixture?.stop();
  });

  it('keeps execute and audit bindings independent across tabs and reload', async () => {
    let loaded = () => page.evaluate(selectGroup('group-alpha'));
    await page.open(fixture.base + '/#resource-groups', 0);
    await until(loaded, 'Group tabs did not load');
    await expectRole('group-alpha', 'execute');
    assert.ok(await page.evaluate(selectGroup('group-beta')));
    assert.ok(await page.evaluate(moveAgentToAudit));
    await until(() => listGroups(process.cwd()).find(item => item.name === 'group-beta')
      ?.__agentColumns?.[AGENT] === 'audit', 'Column was not saved');
    await expectRole('group-alpha', 'execute');
    await expectRole('group-beta', 'audit');

    let origin = await page.evaluate('performance.timeOrigin');
    await page.send('Page.reload');
    await until(async () => await page.evaluate('performance.timeOrigin') !== origin && await loaded(),
      'No fresh document with group tabs');
    await expectRole('group-alpha', 'execute');
    await expectRole('group-beta', 'audit');
  });
});
