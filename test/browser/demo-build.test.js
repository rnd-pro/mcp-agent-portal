/**
 * Browser check of the published demo: demo/build.js writes a build, a static server on a free port serves it under
 * its base path (the GitHub Pages one and the root), and the app boots without a missing module or a page error.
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

const BUILD_SCRIPT = fileURLToPath(new URL('../../demo/build.js', import.meta.url));
const TYPES = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
};
const SETTLE_MS = 5000;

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

  before(async () => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-demo-build-'));
    chrome = await launchChrome(chromePath);
    await chrome.page.viewport(1440, 900);
  });

  after(async () => {
    await chrome?.close();
    fs.rmSync(out, {
      recursive: true,
      force: true,
    });
  });

  for (let base of ['/mcp-agent-portal/', '/']) {
    it(`boots under ${base}`, async () => {
      execFileSync(process.execPath, [BUILD_SCRIPT, '--out', out, '--base', base], { stdio: 'pipe' });
      let site = await serve(out, base);
      try {
        await chrome.page.open(site.url, SETTLE_MS);
        let state = await chrome.page.evaluate(`({
          app: Boolean(customElements.get('panel-layout')),
          workspace: document.querySelector('#main-layout').childElementCount,
          tabs: document.querySelector('project-tabs').childElementCount,
        })`);
        assert.deepEqual(site.missing.filter(file => file.endsWith('.js')), [], 'every requested module is in the build');
        assert.ok(state.workspace > 0, `the workspace is mounted: ${JSON.stringify(state)}`);
        assert.ok(state.tabs > 0, 'the project tabs are mounted');
      } finally {
        await site.close();
      }
    });
  }
});
