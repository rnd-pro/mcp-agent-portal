// No arguments: inspect local assets only. An explicit browser and transport start one isolated run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { comparePortal } from '../../test/browser/support/portal-comparison.js';
import { createTrafficProbe } from '../../test/browser/support/portal-traffic.js';
import { verifyPortalWebBuild } from './portal-web-build.js';

let web = fileURLToPath(new URL('../../dist/web', import.meta.url));
let { values: { browser, mode } } = parseArgs({
  options: { browser: { type: 'string' }, mode: { type: 'string' } },
});

function preflight() {
  let manifest = verifyPortalWebBuild(web);
  console.log(JSON.stringify({
    build: manifest.hashedApp,
    target: manifest.target,
    builtAt: manifest.builtAt,
    safariInstalled: fs.existsSync('/Applications/Safari.app'),
    usage: 'npm run browser:comparison -- --browser=safari|tauri|chrome --mode=fallback|mux',
  }));
  return manifest;
}

async function prepareHome() {
  // Exclude provider CLIs before the isolation preload prepends its keychain guard.
  process.env.PATH = '/usr/bin:/bin';
  await import('../../test/setup/isolated-home.js');
  let root = path.join(os.homedir(), 'comparison');
  Object.assign(process.env, {
    AGENT_PORTAL_WEB_ROOT: root,
    AGENT_PORTAL_PORT: '0',
    AGENT_PORTAL_LAN: '0',
    AGENT_PORTAL_BIND_HOST: '127.0.0.1',
    AGENT_PORTAL_DEMO_MODE: '0',
    PORTAL_UI_CYCLE: mode === 'mux' ? '1' : '0',
  });
  // Prevent startup model discovery from contacting remote catalogs.
  delete process.env.CHROME_DEBUG_PORT;
  let request = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    let url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Only loopback HTTP is available');
    return request(input, { ...options, redirect: 'error' });
  };
  fs.cpSync(web, root, { recursive: true, filter: file => !/index\.html\.(br|gz)$/.test(file) });
  return root;
}

function installProbe(root, build, fixture) {
  let { base, projectId, secondProjectId } = fixture;
  if (!projectId || !secondProjectId || projectId === secondProjectId) throw new Error('Expected two open projects');
  let config = JSON.stringify({ build: build.hashedApp, browser, mode, projects: [projectId, secondProjectId] });
  let policy = `default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self' ${base.replace('http:', 'ws:')}`;
  let probe = `<meta http-equiv="Content-Security-Policy" content="${policy}"><script>(${comparePortal})(${config}, (${createTrafficProbe})())</script>`;
  let index = path.join(root, 'index.html');
  let html = fs.readFileSync(index, 'utf8').replace(/<link[^>]+https:\/\/fonts\.googleapis\.com[^>]*>/g, '');
  if (!html.includes('<head>')) throw new Error('Cannot instrument the Portal document');
  fs.writeFileSync(index, html.replace('<head>', () => '<head>' + probe));
  fs.writeFileSync(path.join(root, 'comparison.html'),
    '<!doctype html><meta charset="utf-8"><pre></pre><script>document.querySelector("pre").textContent = JSON.stringify(JSON.parse(decodeURIComponent(location.hash.slice(1))), null, 2)</script>');
  return base + '/?lang=ru#workflow-board?project=' + projectId;
}

async function run(build) {
  let root = await prepareHome();
  let { startPortalFixture } = await import('../../test/browser/support/portal-fixture.js');
  if (verifyPortalWebBuild(root).hashedApp !== build.hashedApp) throw new Error('The build changed during setup');
  let fixture = await startPortalFixture({ twoProjects: true });
  let sockets = new Set();
  fixture.server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  let chrome;
  let timer;
  try {
    let url = installProbe(root, build, fixture);
    let finished = new Promise((resolve, reject) => {
      let visits = 0;
      timer = setTimeout(() => reject(new Error('Comparison timed out after ' + visits + ' project visits')), 180000);
      fixture.server.on('request', (req, res) => {
        if (req.url === '/api/projects/seen') visits++;
        if (/^\/comparison\.html\?ok=[01]$/.test(req.url)) {
          res.once('finish', () => resolve(req.url.endsWith('1')));
        }
      });
    });
    if (browser === 'chrome') {
      let { findChrome, launchChrome } = await import('../../test/browser/support/chrome.js');
      let executable = findChrome();
      if (!executable) throw new Error('Chrome not found');
      chrome = await launchChrome(executable);
      await chrome.page.viewport(1440, 900);
      await chrome.page.open(url, 300);
    } else if (browser === 'tauri') {
      console.log('Open in the disposable portal-comparison example. Keep the window visible until it closes.\n' + url);
    } else {
      console.log('Open in a separate Safari private window. Keep the page visible until the JSON report appears.\n' + url);
    }
    let passed = await finished;
    if (chrome) {
      await chrome.page.delay(300);
      console.log(await chrome.page.evaluate('document.querySelector("pre").textContent'));
    }
    if (!passed) throw new Error('Comparison failed. See the browser report.');
  } finally {
    clearTimeout(timer);
    try {
      await chrome?.close();
    } finally {
      for (let socket of sockets) socket.destroy();
      await fixture.stop();
    }
  }
}

try {
  let build = preflight();
  if (process.argv.length > 2) {
    if (!['safari', 'tauri', 'chrome'].includes(browser) || !['fallback', 'mux'].includes(mode)) throw new Error('Specify both browser and mode');
    await run(build);
  }
  process.exit(0);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
