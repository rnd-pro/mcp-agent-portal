/**
 * Browser check of the card visibility filter on an isolated fixture: the Kanban and graph views show the same cards, a
 * settled parent stays with its unfinished child, and the choice survives a reload.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeWorkflowTransitionEvent } from '../../src/iso/workflow-board.js';
import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';
import { trackPage } from './support/settled-page.js';

const WINDOW_MS = 1500;
const DAY_MS = 24 * 60 * 60 * 1000;

const boardProbe = `(() => {
  let board = document.querySelector('pg-workspace:not([hidden]) pg-workflow-board');
  let shown = selector => {
    let element = board?.querySelector(selector);
    return Boolean(element?.getClientRects().length);
  };
  return {
    visibility: board?.ref.visibilitySelect.value,
    kanban: shown('.wb-board'),
    graph: shown('.wb-graph-canvas'),
    cards: [...board?.querySelectorAll('[data-sn-board-card-id]') ?? []].map(card => card.dataset.snBoardCardId).sort(),
    graphText: board?.ref.graphStats.textContent,
  };
})()`;

let chromePath = findChrome();

describe('card visibility filter in the browser', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
  let fixture;
  let browser;
  let page;
  let tracker;

  let fresh = [
    'fixture-card-1',
    'fixture-card-2',
    'fixture-card-3',
  ];
  let active = [
    ...fresh,
    'open-child',
    'settled-parent',
  ];
  let all = [
    ...active,
    'settled-long-ago',
  ].sort();

  before(async () => {
    fixture = await startPortalFixture();
    let { getWorkflowBoardService } = await import('../../src/node/workflow-board-service.js');
    let { getStateGraph } = await import('../../src/node/state-graph.js');
    let { humanPrincipal } = await import('../../src/node/server/principal.js');
    let principal = humanPrincipal({
      transport: {
        channel: 'loopback',
      },
      label: 'local-human',
    });
    let stateGraph = getStateGraph();
    let addCard = (id, extra = {}) => getWorkflowBoardService().createOrUpdateCard({
      id,
      title: id,
      columnId: 'ready',
      projectId: fixture.projectId,
      cwd: fixture.projectDir,
      ...extra,
    }, principal);
    let settledAt = Date.now() - 20 * DAY_MS;
    for (let id of ['settled-parent', 'settled-long-ago']) {
      addCard(id);
      let card = stateGraph.get(`workflowCards/${id}`);
      let event = normalizeWorkflowTransitionEvent({
        id: `${id}-settled`,
        boardId: card.boardId,
        cardId: id,
        fromColumnId: 'ready',
        toColumnId: 'done',
        status: 'accepted',
        createdAt: settledAt,
      });
      stateGraph.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            columnId: 'done',
          },
        },
        {
          op: 'set',
          path: `workflowTransitions/${event.id}`,
          value: event,
        },
      ], 'test');
    }
    addCard('open-child', {
      parentCardId: 'settled-parent',
    });
    browser = await launchChrome(chromePath);
    page = browser.page;
    tracker = await trackPage(page);
    await page.viewport(1440, 900);
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
  });

  let settle = (label, since = 0) => tracker.settle({
    read: boardProbe,
    windowMs: WINDOW_MS,
    since,
    label,
  });

  let act = async (label, action) => {
    let since = await tracker.now();
    await page.evaluate(`(() => {
      let board = document.querySelector('pg-workspace:not([hidden]) pg-workflow-board');
      ${action}
    })()`);
    return settle(label, since);
  };

  let choose = value => act(`choose ${value}`, `
    board.ref.visibilitySelect.value = '${value}';
    board.ref.visibilitySelect.dispatchEvent(new Event('change', { bubbles: true }));
  `);

  it('shows the same cards in Kanban and graph and keeps the choice', async () => {
    let url = `${fixture.base}/#workflow-board?project=${fixture.projectId}`;
    await tracker.open(url);
    let first = await settle('first load');
    assert.equal(first.visibility, 'active');
    assert.ok(first.kanban);
    assert.deepEqual(first.cards, active);

    let graph = await act('open graph', 'board.ref.graphViewBtn.click();');
    assert.ok(graph.graph);
    assert.match(graph.graphText, /\b5 cards\b/);
    assert.match(graph.graphText, /settled-parent → open-child/);

    graph = await choose('all');
    assert.match(graph.graphText, /\b6 cards\b/);
    assert.match(graph.graphText, /settled-parent → open-child/);

    let kanban = await act('open Kanban', 'board.ref.kanbanViewBtn.click();');
    assert.ok(kanban.kanban);
    assert.deepEqual(kanban.cards, all);

    await tracker.open(url);
    let reloaded = await settle('reload');
    assert.equal(reloaded.visibility, 'all');
    assert.deepEqual(reloaded.cards, all);

    assert.deepEqual((await choose('week')).cards, active);
  });
});
