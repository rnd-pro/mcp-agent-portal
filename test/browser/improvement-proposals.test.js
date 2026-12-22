/**
 * The owner's view of the improvement proposals card in the card inspector: only this view is shown for the card,
 * an approval names the revision on screen, several items are approved in one step, rejected items stay collapsed and
 * comments are kept. PROPOSALS_SCREENSHOTS names a folder for review images.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DISCUSSION_CARD_ID } from '../../src/iso/workflow-board.js';
import { PROPOSAL_LOCALE_MESSAGES } from '../../web/common/proposal-locales.js';
import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';

const SETTLE_MS = 3000;
const SETTINGS = 'pg-workspace:not([hidden]) pg-settings-panel';
const VIEW = 'pg-workspace:not([hidden]) pg-improvement-proposals';

let itemScript = (finding, body) => `(() => {
  let item = [...document.querySelectorAll('${VIEW} pg-proposal-item')].find((entry) => entry.textContent.includes(${JSON.stringify(finding)}));
  ${body}
})()`;
let shownButtons = (finding) => itemScript(finding, `return [...item.querySelectorAll('footer sn-button')]
  .filter((button) => !button.hidden).map((button) => button.textContent.trim());`);
let press = (finding, label) => itemScript(finding, `[...item.querySelectorAll('footer sn-button')]
  .find((button) => button.textContent.trim() === ${JSON.stringify(label)}).click();`);
let choose = (finding) => itemScript(finding, 'item.querySelector(\'sn-checkbox input\').click();');
let textOf = (finding) => itemScript(finding, 'return item.innerText;');

let chromePath = findChrome();

describe('improvement proposals in the card inspector', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
  let fixture;
  let browser;
  let page;
  let proposals;
  let graph;
  let agent;
  let owner;

  let stored = (id) => graph.get(`improvementProposals/${id}`);
  let taskCards = () => Object.values(graph.get('workflowCards')).filter((card) => card.metadata?.proposal);
  let record = (values) => {
    let result = proposals.record({
      kind: 'problem',
      projectId: fixture.projectId,
      expectedBenefit: 'Fewer repeated runs.',
      acceptanceCriteria: ['The covering test passes.'],
      evidence: [
        {
          type: 'commit',
          ref: 'abcdef1',
          note: 'First seen here.',
        },
      ],
      ...values,
    }, {
      principal: agent,
    });
    assert.equal(result.ok, true, result.message);
    return result.item;
  };
  let openSettings = async () => {
    await page.open('about:blank', 100);
    await page.open(`${fixture.base}/#settings?category=teamMemory`, SETTLE_MS);
    await page.evaluate(`document.querySelector('${SETTINGS} [data-category="teamMemory"] .pg-settings-toggle').scrollIntoView({ block: 'center' })`);
    await page.delay(300);
  };
  let toggle = (key) => `[...document.querySelectorAll('${SETTINGS} .pg-settings-toggle')]
    .find((label) => label.textContent.trim() === ${JSON.stringify(PROPOSAL_LOCALE_MESSAGES.en[`portal.proposals.${key}`])}).querySelector('input').click()`;
  let openCard = async () => {
    await page.open('about:blank', 100);
    await page.open(`${fixture.base}/#workflow-board`, SETTLE_MS);
    await page.evaluate(`(() => {
      let card = [...document.querySelectorAll('pg-workspace:not([hidden]) .sn-kanban-card')]
        .find((entry) => entry.textContent.includes('Improvement proposals'));
      card.querySelector('.sn-kanban-card-select').click();
      // A narrow window folds the inspector to its rail; on a phone the owner opens it full screen.
      let panel = document.querySelector('pg-workspace:not([hidden]) pg-workflow-card-inspector').closest('layout-node');
      if (panel.hasAttribute('collapsed')) panel.querySelector('.collapse-btn').click();
      if (innerWidth < 720) panel.querySelector('.fullscreen-btn').click();
    })()`);
    await page.delay(1000);
  };

  before(async () => {
    fixture = await startPortalFixture();
    let { getWorkflowBoardService } = await import('../../src/node/workflow-board-service.js');
    let { getStateGraph } = await import('../../src/node/state-graph.js');
    let { agentPrincipal, humanPrincipal } = await import('../../src/node/server/principal.js');
    proposals = getWorkflowBoardService().improvementProposals;
    graph = getStateGraph();
    agent = agentPrincipal({
      slug: 'orchestrator',
    });
    owner = humanPrincipal({
      label: 'local-human',
    });
    browser = await launchChrome(chromePath);
    page = browser.page;
    await page.viewport(1280, 900);
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
  });

  it('shows the items instead of the run sections and offers no card actions on the board', async () => {
    record({
      finding: 'Exports lose the last row.',
      proposedChange: 'Flush the writer before closing the file.',
    });
    record({
      finding: 'A finding without a project.',
      proposedChange: 'Name the project.',
      projectId: null,
    });
    await openCard();
    assert.deepEqual(await page.evaluate(`(() => {
      let inspector = document.querySelector('pg-workspace:not([hidden]) pg-workflow-card-inspector');
      let card = [...document.querySelectorAll('pg-workspace:not([hidden]) .sn-kanban-card')]
        .find((entry) => entry.textContent.includes('Improvement proposals'));
      return {
        sections: inspector.querySelector('.wci-content').getBoundingClientRect().height,
        actions: card.querySelectorAll('.sn-kanban-card-actions').length,
        draggable: card.draggable,
      };
    })()`), {
      sections: 0,
      actions: 0,
      draggable: false,
    });
    assert.deepEqual(await page.evaluate(shownButtons('Exports lose')), ['Approve and start', 'Defer', 'Reject']);
    assert.deepEqual(await page.evaluate(shownButtons('without a project')), ['Defer', 'Reject']);
    assert.match(await page.evaluate(textOf('without a project')), /target project is not registered/);
  });

  it('refuses a revision that changed after it was read and shows the new text', async () => {
    let item = record({
      finding: 'The cache is never cleared.',
      proposedChange: 'Clear the cache on start.',
    });
    await openCard();
    // The page keeps the old text on screen: its reload is held until the approval was answered.
    let answered = false;
    await page.intercept(['*/api/workflow-board/proposals*'], ({ method }) => {
      if (method === 'POST') answered = true;
      return method === 'GET' && !answered ? 'fail' : 'continue';
    });
    proposals.revise({
      id: item.id,
      revision: item.revision,
      patch: {
        proposedChange: 'Clear the cache on every deploy.',
      },
    }, {
      principal: agent,
    });
    await page.evaluate(press('The cache is never', 'Approve and start'));
    await page.delay(1500);
    await page.resetIntercept();
    assert.equal(answered, true);
    let text = await page.evaluate(textOf('The cache is never'));
    assert.match(text, /The text changed since you read it/);
    assert.match(text, /Clear the cache on every deploy/);
    assert.equal(stored(item.id).state, 'open');
    assert.deepEqual(taskCards(), []);
  });

  it('approves the chosen items in one step and leaves the rest open', async () => {
    let chosen = ['Builds repeat the install.', 'Logs hide the exit code.'].map((finding) => record({
      finding,
      proposedChange: `Fix: ${finding}`,
    }));
    let rest = record({
      finding: 'Tests share one port.',
      proposedChange: 'Use free ports.',
    });
    await openCard();
    for (let { finding } of chosen) await page.evaluate(choose(finding));
    await page.delay(200);
    await page.evaluate(`document.querySelector('${VIEW} .approve-selected sn-button').click()`);
    await page.delay(1500);
    assert.deepEqual(chosen.map(({ id }) => stored(id).state), ['approved', 'approved']);
    assert.equal(stored(rest.id).state, 'open');
    assert.deepEqual(taskCards().map((card) => [card.metadata.proposal.id, card.projectId]).sort(),
      chosen.map(({ id }) => [id, fixture.projectId]).sort());
    assert.deepEqual(await page.evaluate(shownButtons('Builds repeat')), ['Open task']);
  });

  it('keeps deferred items in the list and rejected ones in the collapsed list, without a task', async () => {
    let before = taskCards().length;
    await openCard();
    await page.evaluate(press('Tests share', 'Defer'));
    await page.delay(800);
    assert.match(await page.evaluate(textOf('Tests share')), /Deferred/);
    await page.evaluate(press('without a project', 'Reject'));
    await page.delay(800);
    assert.deepEqual(await page.evaluate(`(() => {
      let list = document.querySelector('${VIEW} .rejected');
      return [list.open, list.querySelector('summary').textContent, list.querySelectorAll('pg-proposal-item').length];
    })()`), [false, 'Rejected: 1', 1]);
    assert.deepEqual(await page.evaluate(shownButtons('without a project')), ['Reopen']);
    assert.equal(taskCards().length, before);
  });

  it('adds a comment to the discussion', async () => {
    await page.evaluate(`(() => {
      let view = document.querySelector('${VIEW}');
      view.querySelector('textarea').value = 'Start with the exports.';
      [...view.querySelectorAll('section > sn-button')].at(-1).click();
    })()`);
    await page.delay(1000);
    assert.match(await page.evaluate(`document.querySelector('${VIEW} .comments').innerText`), /Owner[\s\S]*Start with the exports\./);
    assert.equal(graph.get(`workflowCards/${DISCUSSION_CARD_ID}`).metadata.comments.at(-1).body, 'Start with the exports.');
  });

  it('shows why a task failed and offers a new approval', async () => {
    let item = record({
      finding: 'Retries hide the first error.',
      proposedChange: 'Keep the first error.',
    });
    await proposals.approve({
      items: [
        {
          id: item.id,
          revision: item.revision,
        },
      ],
    }, {
      principal: owner,
    });
    let [task] = stored(item.id).tasks;
    let card = graph.get(`workflowCards/${task.cardId}`);
    graph.commit([
      {
        op: 'set',
        path: `workflowCards/${card.id}`,
        value: {
          ...card,
          columnId: 'rejected',
          metadata: {
            ...card.metadata,
            resolution: {
              status: 'rejected',
              reason: 'The change broke the build.',
            },
          },
        },
      },
    ], 'test');
    await openCard();
    let text = await page.evaluate(textOf('Retries hide'));
    assert.match(text, /Needs review/);
    assert.match(text, /The change broke the build\./);
    assert.deepEqual(await page.evaluate(shownButtons('Retries hide')), ['Approve and start', 'Defer', 'Reject', 'Open task']);
  });

  it('shows a finding that came up again after completion', async () => {
    let item = record({
      finding: 'Reports time out.',
      proposedChange: 'Stream the report.',
    });
    await proposals.approve({
      items: [
        {
          id: item.id,
          revision: item.revision,
        },
      ],
    }, {
      principal: owner,
    });
    graph.merge(`workflowCards/${stored(item.id).tasks[0].cardId}`, {
      columnId: 'done',
    }, 'test');
    proposals.settledItems();
    record({
      finding: 'Reports time out.',
      proposedChange: 'Stream the report.',
      evidence: [
        {
          type: 'commit',
          ref: 'abcdef9',
        },
      ],
    });
    await openCard();
    let text = await page.evaluate(textOf('Reports time out'));
    assert.match(text, /Done/);
    assert.match(text, /Seen again after completion, new sources: 1/);
    assert.deepEqual(await page.evaluate(shownButtons('Reports time out')), ['Reopen', 'Open task']);
  });

  it('switches recording and tracker rows on in the settings, each on its own', async () => {
    let saved = async () => (await (await fetch(`${fixture.base}/api/settings`)).json()).agentPortal?.improvementProposals;
    await openSettings();
    await page.evaluate(toggle('rowsSetting'));
    await page.evaluate(`document.querySelector('${SETTINGS}').ref.saveSettingsBtn.click()`);
    await page.delay(1500);
    assert.deepEqual(await saved(), {
      recording: false,
      trackerRows: {
        enabled: true,
      },
    });
    await openSettings();
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('${SETTINGS} [data-category="teamMemory"] .pg-settings-toggle input')]
      .map((input) => input.checked)`), [false, true]);
    // The next pass of this backend finds no tracker; its state is what the card shows.
    graph.commit([
      {
        op: 'set',
        path: 'improvementProposalRows',
        value: {
          since: Date.now(),
          standingId: 'portal-proposals:card-1',
          rows: {
            'portal-proposals:card-1': {
              taskId: 'portal-proposals:card-1',
              confirmedAt: Date.now(),
              shown: {},
              sending: null,
              conflict: {
                code: 'edited',
                rows: ['12'],
                columns: ['Status'],
              },
            },
          },
          counters: {
            updated: 0,
            retries: 0,
          },
          problem: {
            code: 'tracker_missing',
            message: '',
            at: Date.now(),
            failures: 0,
            retryAt: null,
          },
          syncedAt: null,
        },
      },
    ], 'test');
    await openCard();
    let [notices, height] = await page.evaluate(`(() => {
      let tracker = document.querySelector('${VIEW} .tracker');
      return [tracker.innerText, tracker.getBoundingClientRect().height];
    })()`);
    assert.ok(height > 0, 'the notices are on screen');
    assert.match(notices, /no tracker is configured/);
    assert.match(notices, /Tracker row 12 was changed by a person \(Status\)/);
  });

  it('fits a phone width', async () => {
    await page.viewport(390, 844);
    await openCard();
    let size = await page.evaluate(`(() => {
      let view = document.querySelector('${VIEW}');
      return [view.clientWidth, view.scrollWidth];
    })()`);
    assert.ok(size[0] > 0, 'the view is not on screen');
    assert.ok(size[1] <= size[0], `content ${size[1]} px in ${size[0]} px`);
  });

  it('writes review images', { skip: process.env.PROPOSALS_SCREENSHOTS ? false : 'set PROPOSALS_SCREENSHOTS' }, async () => {
    let shoot = async (name) => {
      let { data } = await page.send('Page.captureScreenshot');
      fs.writeFileSync(path.join(process.env.PROPOSALS_SCREENSHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    };
    for (let [width, height] of [[1280, 900], [390, 844]]) {
      for (let mode of ['dark', 'light']) {
        await page.viewport(1280, 900);
        await openCard();
        await page.evaluate(`document.querySelector('cascade-theme-widget [data-theme-mode="${mode}"]').click()`);
        await page.viewport(width, height);
        await openCard();
        await shoot(`${width}-${mode}-list`);
        await page.evaluate(choose('Exports lose'));
        await page.evaluate(`(() => {
          let view = document.querySelector('${VIEW}');
          view.querySelector('.rejected').open = true;
          view.querySelector('pg-proposal-item details').open = true;
          view.scrollTop = view.scrollHeight;
        })()`);
        await page.delay(300);
        await shoot(`${width}-${mode}-discussion`);
        await page.evaluate(itemScript('Reports time out', 'item.scrollIntoView({ block: \'center\' });'));
        await page.delay(300);
        await shoot(`${width}-${mode}-seen-again`);
        await openSettings();
        await shoot(`${width}-${mode}-settings`);
      }
    }
  });
});
