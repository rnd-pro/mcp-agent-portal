/**
 * Browser check of the published demo: demo/build.js writes a build, a static server on a free port serves it under
 * its base path (the GitHub Pages one, a nested one and the root). The main views show their content without a page
 * error, a console error (the demo reports unknown /api requests there), a missing file, or a request to another host
 * or a backend; the theme controls switch the theme and it survives a reload.
 * Needs a local Chrome (CHROME_PATH): npm run test:browser.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findChrome, launchChrome } from './support/chrome.js';
import { trackPage } from './support/settled-page.js';

const BUILD_SCRIPT = fileURLToPath(new URL('../../demo/build.js', import.meta.url));
const TYPES = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
};
// Page time in which a late problem still counts; idle time is skipped, see support/settled-page.js.
const LOAD_WINDOW_MS = 3000;
const CLICK_WINDOW_MS = 500;
const CONTENT_MS = 10_000;
const VIEWS = {
  dashboard: 'Setup CI pipeline',
  'agent-chat?project=agent-portal': 'Session completed',
  'workflow-board': 'Search in the project file tree',
  settings: 'Server Lifecycle',
};
const WORKSPACE_TEXT = `location.hash + ' ' + (document.querySelector('pg-workspace:not([hidden])')?.innerText ?? '')`;

let chromePath = findChrome();

/**
 * @param {string} root the build
 * @param {string} base the path it is served under
 * @returns {Promise<{url: string, missing: string[], close: () => Promise<void>}>}
 */
async function serve(root, base) {
  let missing = [];
  let server = http.createServer((req, res) => {
    let { pathname } = new URL(req.url, 'http://localhost');
    let file = path.join(root, pathname.slice(base.length) || 'index.html');
    if (!pathname.startsWith(base) || !fs.existsSync(file)) {
      missing.push(pathname);
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(null)));
  let { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}${base}`,
    missing,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

describe('demo build', { skip: chromePath ? false : 'Chrome not found (set CHROME_PATH)' }, () => {
  let out;
  let chrome;
  let tracker;
  /** @type {Set<string>} */
  let built = new Set();

  before(async () => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-demo-build-'));
    chrome = await launchChrome(chromePath);
    await chrome.page.viewport(1440, 900);
    tracker = await trackPage(chrome.page);
  });

  after(async () => {
    await chrome?.close();
    fs.rmSync(out, {
      recursive: true,
      force: true,
    });
  });

  /**
   * The text of the visible workspace once it holds the expected content, or the last text after a busy machine had
   * time to show it.
   * @param {string} content
   */
  async function workspaceText(content) {
    let text = '';
    for (let deadline = Date.now() + CONTENT_MS; !text.includes(content) && Date.now() < deadline;) {
      if (text) await chrome.page.delay(100);
      text = await chrome.page.evaluate(WORKSPACE_TEXT);
    }
    return text;
  }

  /**
   * Serves the build for a base; tests with the same base share one build.
   * @param {string} base
   */
  function buildAndServe(base) {
    let root = path.join(out, encodeURIComponent(base));
    if (!built.has(base)) {
      execFileSync(process.execPath, [BUILD_SCRIPT, '--out', root, '--base', base], { stdio: 'pipe' });
      built.add(base);
    }
    return serve(root, base);
  }

  /**
   * Opens a page of the served build and collects everything that went wrong on it.
   * @param {Awaited<ReturnType<typeof serve>>} site
   * @param {string} view
   */
  async function visit(site, view) {
    let problems = [];
    await chrome.page.open('about:blank', 0);
    chrome.page.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
      problems.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
    });
    chrome.page.on('Runtime.consoleAPICalled', ({ type, args }) => {
      if (type === 'error') problems.push(args.map(arg => arg.value ?? arg.description).join(' '));
    });
    chrome.page.on('Network.requestWillBeSent', ({ request }) => {
      let url = new URL(request.url);
      if (!url.protocol.startsWith('http')) return;
      if (!request.url.startsWith(site.url) || url.pathname.includes('/api/')) problems.push(`outside request: ${request.url}`);
    });
    chrome.page.on('Network.webSocketCreated', ({ url }) => problems.push(`outside socket: ${url}`));
    site.missing.length = 0;
    await tracker.open(`${site.url}#${view}`);
    await tracker.settle({
      read: WORKSPACE_TEXT,
      windowMs: LOAD_WINDOW_MS,
      label: `${site.url}#${view}`,
    });
    return [
      ...problems,
      ...site.missing.map(file => `missing file: ${file}`),
    ];
  }

  for (let base of ['/mcp-agent-portal/', '/p/x/y/', '/']) {
    it(`shows the main views under ${base}`, async () => {
      let site = await buildAndServe(base);
      try {
        for (let [view, content] of Object.entries(VIEWS)) {
          assert.deepEqual(await visit(site, view), [], `${view} loads without problems`);
          let text = await workspaceText(content);
          assert.ok(text.includes(content), `${view} shows "${content}": ${JSON.stringify(text.slice(0, 300))}`);
        }
      } finally {
        await site.close();
      }
    });
  }

  it('switches the theme with the header controls and keeps it after a reload', async () => {
    let site = await buildAndServe('/p/x/y/');
    let read = `({
      scheme: getComputedStyle(document.documentElement).colorScheme,
      background: getComputedStyle(document.body).backgroundColor,
      stored: localStorage.getItem('agentPortal.theme'),
    })`;
    let theme = () => chrome.page.evaluate(read);
    let click = async selector => {
      let since = await tracker.now();
      await chrome.page.evaluate(`document.querySelector('${selector}').click()`);
      return tracker.settle({
        read,
        windowMs: CLICK_WINDOW_MS,
        since,
        label: `click on ${selector}`,
      });
    };
    try {
      await visit(site, 'dashboard');
      let initial = await theme();
      assert.equal(initial.scheme, 'dark');
      await click('.ctw-trigger');
      let modern = await click('[data-theme-variant="modern"]');
      assert.notEqual(modern.stored, initial.stored, 'the theme variant is stored');
      let light = await click('[data-theme-mode="light"]');
      assert.equal(light.scheme, 'light');
      assert.notEqual(light.background, modern.background, 'the light mode changes the page');
      assert.deepEqual(await visit(site, 'dashboard'), []);
      assert.deepEqual(await theme(), light, 'the reloaded page keeps the theme');
      await click('.ctw-trigger');
      let dark = await click('[data-theme-mode="dark"]');
      assert.equal(dark.scheme, 'dark');
      assert.equal(dark.background, modern.background, 'the dark mode returns');
    } finally {
      await site.close();
    }
  });
});
