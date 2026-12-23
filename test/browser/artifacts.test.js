/**
 * The results of a task in the card inspector and on the project's Artifacts page: labels, access, the hidden temporary
 * entries, the filters and the file that opens. ARTIFACTS_SCREENSHOTS names a folder for review images.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { findChrome, launchChrome } from './support/chrome.js';
import { startPortalFixture } from './support/portal-fixture.js';

const SETTLE_MS = 3000;
const PAGE = 'pg-workspace:not([hidden]) pg-artifacts';
const CARD = 'pg-workspace:not([hidden]) pg-card-artifacts';
const HOUR = 60 * 60 * 1000;

let labels = (view) => `[...document.querySelectorAll('${view} pg-artifact-list li')].map((row) => row.querySelector('.name').innerText.split('\\n')[0].trim())`;
let row = (view, label) => `[...document.querySelectorAll('${view} pg-artifact-list li')].find((item) => item.querySelector('.name').innerText.startsWith(${JSON.stringify(label)}))`;
let choose = (filter, label) => `(() => {
  let select = document.querySelector('${PAGE} sn-select[aria-label="${filter}"]');
  select.querySelector('.sn-select-trigger').click();
  [...select.querySelectorAll('.sn-select-option')].find((option) => option.textContent === ${JSON.stringify(label)}).click();
})()`;

let chromePath = findChrome();

describe('results of agent tasks', { skip: chromePath ? false : 'no local Chrome; set CHROME_PATH' }, () => {
  let fixture;
  let browser;
  let page;

  async function shoot(name) {
    let folder = process.env.ARTIFACTS_SCREENSHOTS;
    if (!folder) return;
    fs.mkdirSync(folder, {
      recursive: true,
    });
    let { data } = await page.send('Page.captureScreenshot');
    fs.writeFileSync(path.join(folder, `${name}.png`), Buffer.from(data, 'base64'));
  }

  function seed(graph, repository) {
    let root = path.dirname(repository);
    let kept = path.join(root, '.agent-workspaces/artifacts/storefront-web/fixture-card-1');
    let worktree = path.join(repository, '.agent-portal-worktrees/fixture-card-2');
    let write = (dir, name, body) => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(dir, name), body);
      return {
        path: name,
        sha256: crypto.createHash('sha256').update(body).digest('hex'),
      };
    };
    let now = Date.now();
    let first = write(`${kept}-first`, 'tmp/checkout-report.md', '# Checkout report\n\nFirst draft.\n');
    let gone = write(kept, 'tmp/load-times.csv', 'page,ms\n');
    let files = [
      write(kept, 'tmp/checkout-report.md', `# Checkout report\n\n${'All steps pass on desktop.\n'.repeat(90)}`),
      write(kept, 'tmp/checkout-page.html', '<h1>Checkout</h1><script>document.title = "ran";</script>\n'),
      gone,
    ];
    fs.rmSync(path.join(kept, gone.path));
    write(worktree, 'tmp/draft-notes.md', 'Draft notes.\n');
    let change = (id, title, metadata) => {
      let card = graph.get(`workflowCards/${id}`);
      return {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          title,
          metadata: {
            ...card.metadata,
            ...metadata,
          },
        },
      };
    };
    graph.commit([
      change('fixture-card-1', 'Shorten the checkout to two steps', {
        tracker: {
          sourceId: 'google-sheets:fictional-table/Tasks',
          taskId: 'task-42',
          taskNumber: '42',
        },
        outputs: {
          dir: kept,
          files,
          runId: 'run-checkout-7',
          auditRunId: 'run-audit-8',
          keptAt: now - 2 * HOUR,
          earlier: [
            {
              dir: `${kept}-first`,
              files: [first],
              runId: 'run-checkout-3',
              keptAt: now - 30 * HOUR,
            },
          ],
        },
        publication: {
          commits: [
            {
              sha: '4be1c0a97d5f4be1c0a97d5f4be1c0a97d5f4be1',
              subject: 'feat(checkout): merge address and payment steps',
              at: now - 3 * HOUR,
            },
          ],
          preview: {
            state: 'published',
            link: 'https://previews.example/p/checkout/',
            title: 'Checkout in two steps',
            sourceRevision: '4be1c0a97d5f',
            rule: {
              document: 'workspace/storefront-web/context.md',
              revision: '3',
            },
            publishedAt: now - HOUR,
          },
        },
        resultDocument: {
          documentId: 'fictional-document',
        },
        resultDelivery: {
          status: 'delivered',
          revision: 'rev-12',
          at: now - HOUR / 2,
        },
      }),
      change('fixture-card-2', 'Compare delivery options', {
        worktree: {
          path: worktree,
        },
        outputs: {
          paths: ['tmp/draft-notes.md'],
          runId: 'run-delivery-1',
        },
      }),
    ], 'test');
    graph.setSettings({
      projectsRoot: root,
    });
  }

  before(async () => {
    fixture = await startPortalFixture();
    let { getStateGraph } = await import('../../src/node/state-graph.js');
    let graph = getStateGraph();
    seed(graph, graph.getProjectHistory().find((project) => project.id === fixture.projectId).path);
    browser = await launchChrome(chromePath);
    page = browser.page;
    await page.viewport(1440, 900);
  });

  after(async () => {
    await browser?.close();
    await fixture?.stop();
  });

  it('lists the results of the project without the temporary ones', async () => {
    await page.open(`${fixture.base}/#artifacts?project=${fixture.projectId}`, SETTLE_MS);
    assert.deepEqual(await page.evaluate(labels(PAGE)), [
      'Result document',
      'Checkout in two steps',
      'checkout-report.md',
      'checkout-page.html',
      'load-times.csv',
      'feat(checkout): merge address and payment steps',
      'checkout-report.md',
      '#42',
    ]);
    assert.match(await page.evaluate(`${row(PAGE, 'checkout-report.md')}.innerText`), /#42 Shorten the checkout[^]*File · 2 KB · .* · Only on this Mac · Run run-checkout-7/);
    assert.match(await page.evaluate(`${row(PAGE, 'load-times.csv')}.innerText`), /Missing/i);
    assert.equal(await page.evaluate(`[...${row(PAGE, 'load-times.csv')}.querySelectorAll('.name a, .download')].every((link) => !link.checkVisibility())`), true);
    await shoot('1-project-page');
  });

  it('shows the temporary ones on request and filters by type and task', async () => {
    await page.evaluate(`document.querySelector('${PAGE} header sn-checkbox input').click()`);
    await page.delay(200);
    assert.ok((await page.evaluate(labels(PAGE))).includes('draft-notes.md'));
    await page.evaluate(choose('Type', 'File'));
    await page.delay(200);
    assert.equal((await page.evaluate(labels(PAGE))).length, 5);
    assert.equal(await page.evaluate(`Boolean(document.querySelector('${PAGE} .sn-select-dropdown[data-visible]'))`), false);
    await shoot('2-project-page-files-with-temporary');
    await page.evaluate(choose('Task', 'Compare delivery options'));
    await page.delay(200);
    assert.deepEqual(await page.evaluate(labels(PAGE)), ['draft-notes.md']);
  });

  it('lists the results of a card in its inspector', async () => {
    await page.open('about:blank', 100);
    await page.open(`${fixture.base}/#workflow-board?project=${fixture.projectId}`, SETTLE_MS);
    await page.evaluate(`(() => {
      [...document.querySelectorAll('pg-workspace:not([hidden]) .sn-kanban-card')]
        .find((entry) => entry.textContent.includes('Shorten the checkout')).querySelector('.sn-kanban-card-select').click();
      let panel = document.querySelector('pg-workspace:not([hidden]) pg-workflow-card-inspector').closest('layout-node');
      if (panel.hasAttribute('collapsed')) panel.querySelector('.collapse-btn').click();
    })()`);
    await page.delay(1500);
    assert.equal((await page.evaluate(labels(CARD))).length, 8);
    assert.equal(await page.evaluate(`document.querySelector('${CARD} .task').checkVisibility()`), false);
    await page.evaluate(`document.querySelector('${CARD}').closest('section').scrollIntoView()`);
    await page.delay(300);
    await shoot('3-card-list');
  });

  it('opens a page file as text and runs nothing of it', async () => {
    let href = await page.evaluate(`${row(CARD, 'checkout-page.html')}.querySelector('.name a').href`);
    await page.open(href, 500);
    assert.match(await page.evaluate('document.body.innerText'), /<h1>Checkout<\/h1><script>/);
    assert.notEqual(await page.evaluate('document.title'), 'ran');
  });
});
