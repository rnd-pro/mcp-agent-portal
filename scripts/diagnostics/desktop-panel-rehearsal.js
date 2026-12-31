#!/usr/bin/env node
// Browser rehearsal of the Runtime Control desktop release panel against an isolated serve run.
// Provisions the product's managed Playwright into the isolated test home (never the real profile), then either
// evaluates one expression (--probe) or drives the rendered panel of a running serve run (--ready, --group).
// Page helpers: desktop-panel-page.js. Checks and constants: desktop-panel-checks.js. Scene groups: desktop-panel-scenes*.js.
//
// Usage:
//   node scripts/diagnostics/desktop-panel-rehearsal.js --probe
//   node scripts/diagnostics/desktop-panel-rehearsal.js --ready <ready.json> --group <C|D1|D2|A|A10|B|H> --out <dir>
import '../../test/setup/isolated-home.js';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { buttonCentre, clickAt, focusSource, readPanel } from './desktop-panel-page.js';
import { button, delay, DESKTOP, GROUPS, hasText, READY_WAIT_MS, SCENE_WAIT_MS } from './desktop-panel-checks.js';
import { runGroupA } from './desktop-panel-scenes-a.js';
import { runGroupA10, runGroupB, runGroupC, runGroupD1, runGroupD2, runGroupH } from './desktop-panel-scenes.js';

let { values } = parseArgs({
  options: {
    probe: { type: 'boolean' },
    ready: { type: 'string' },
    group: { type: 'string' },
    out: { type: 'string' },
  },
});

let { managedPlaywrightPaths, provisionManagedPlaywright } = await import('../../src/node/browser/managed-playwright.js');
let { findChrome, launchChrome } = await import('../../test/browser/support/chrome.js');

let paths = managedPlaywrightPaths();
let isolatedRoot = fs.realpathSync(process.env.TEST_ISOLATION_ROOT ?? process.env.HOME);
if (!path.resolve(paths.installRoot).startsWith(isolatedRoot + path.sep)) {
  throw new Error(`Managed Playwright install root is outside the isolated root: ${paths.installRoot}`);
}

let started = Date.now();
let status = await provisionManagedPlaywright();
console.log(`version: ${status.version ?? status.playwrightVersion ?? 'unknown'}`);
console.log(`browserRevision: ${status.browserRevision ?? 'unknown'}`);
console.log(`available: ${status.available}`);
console.log(`installRoot: ${paths.installRoot}`);
console.log(`duration: ${Date.now() - started} ms`);

let executable = findChrome();
console.log(`chrome: ${executable ? 'found' : 'missing'}`);
if (!executable) throw new Error('No managed Chromium executable after provisioning.');

if (values.probe) {
  let { page, close } = await launchChrome(executable);
  try {
    let result = await page.send('Runtime.evaluate', { expression: '1+1', returnByValue: true });
    console.log(`probe: about:blank 1+1 = ${result?.result?.value}`);
  } finally {
    await close();
  }
} else {
  await runGroup();
}

async function runGroup() {
  if (!values.ready || !values.group || !values.out) {
    throw new Error('usage: --ready <ready.json> --group <C|D1|D2|A|A10|B|H> --out <dir>');
  }
  if (!GROUPS.includes(values.group)) throw new Error(`Unknown group "${values.group}". Use one of: ${GROUPS.join(', ')}`);
  let out = path.resolve(values.out);
  fs.mkdirSync(out, { recursive: true });
  let rows = path.join(out, 'rows.txt');
  let pageErrors = [];
  let restores = [];

  let readyWait = Date.now();
  while (!fs.existsSync(values.ready)) {
    if (Date.now() - readyWait > READY_WAIT_MS) throw new Error(`ready file not written: ${values.ready}`);
    await delay(500);
  }
  let ready = JSON.parse(fs.readFileSync(values.ready, 'utf8'));
  console.log(`ready: port ${ready.port} unmanaged=${ready.unmanaged} webRoot=${ready.webRoot}`);

  let { page, close } = await launchChrome(executable);
  try {
    await page.viewport(1280, 1000);
    await page.send('Network.enable');
    await page.send('Network.setBlockedURLs', { urls: ['https://*'] });
    page.watch('Runtime.exceptionThrown', (event) => pageErrors.push(event.exceptionDetails?.text ?? 'exception'));
    if (values.group === 'D2') {
      await page.intercept([`*${DESKTOP}`], (request) => (request.method === 'GET' ? 'fail' : 'continue'));
    }
    let url = `http://127.0.0.1:${ready.port}/#runtime`;
    await page.open(url, 1500);

    let state = async () => ({ ...(await page.evaluate(`(${readPanel.toString()})()`)), pageErrors: [...pageErrors] });
    let pressLabel = async (label, times = 1) => {
      for (let index = 0; index < times; index += 1) {
        let point = await page.evaluate(`(${buttonCentre.toString()})(${JSON.stringify(label)})`);
        if (!point) throw new Error(`No button labelled "${label}"`);
        await clickAt(page, point);
      }
    };
    let typeSource = async (text) => {
      let point = await page.evaluate(`(${focusSource.toString()})()`);
      if (!point) throw new Error('No source input');
      await clickAt(page, point);
      await page.evaluate(`(${focusSource.toString()})()`);
      await page.send('Input.insertText', { text });
    };
    let scene = async (id, expected, check, { timeoutMs = SCENE_WAIT_MS, mode = 'real' } = {}) => {
      let began = Date.now();
      let current = await state();
      let ok = false;
      while (true) {
        current = await state();
        ok = Boolean(current.found) && !current.missingKey && current.pageErrors.length === 0 && check(current);
        if (ok || Date.now() - began > timeoutMs) break;
        await delay(500);
      }
      let shot = await page.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(out, `${id}.png`), Buffer.from(shot.data, 'base64'));
      let observed = JSON.stringify({
        status: current.texts?.status?.text,
        statusVisible: current.texts?.status?.visible,
        error: current.texts?.error?.text,
        warning: current.texts?.runtimeWarning?.text,
        info: current.texts?.runtimeInfo?.text,
        staged: current.texts?.stagedText?.text,
        preview: current.texts?.previewText?.text,
        buttons: current.buttons,
        source: current.source,
        missingKey: current.missingKey,
        pageErrors: current.pageErrors,
        bundles: current.bundles,
      });
      let line = `${id} | ${expected} | ${observed} | ${ok ? 'ok' : 'FAIL'} | ${mode}`;
      fs.appendFileSync(rows, `${line}\n`);
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}`);
      return ok;
    };
    let readyCount = () => {
      let dir = path.join(ready.stateDir, 'runtime-continuity', 'desktop-handovers');
      return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
    };
    let offered = async () => {
      let began = Date.now();
      while (Date.now() - began < SCENE_WAIT_MS) {
        let current = await state();
        if (button('Check Development releases')(current)?.enabled && hasText('status', 'is available')(current)) return;
        await delay(500);
      }
      throw new Error('Check did not offer a release in time');
    };
    let ctx = { page, ready, rows, restores, scene, state, pressLabel, typeSource, readyCount, offered };

    if (values.group === 'C') await runGroupC(ctx);
    if (values.group === 'D1') await runGroupD1(ctx);
    if (values.group === 'D2') await runGroupD2(ctx);
    if (values.group === 'A') await runGroupA(ctx);
    if (values.group === 'A10') await runGroupA10(ctx);
    if (values.group === 'B') await runGroupB(ctx);
    if (values.group === 'H') await runGroupH(ctx);
  } finally {
    for (let restore of restores) {
      try {
        restore();
      } catch (error) {
        console.error(`restore failed: ${error.message}`);
      }
    }
    await close();
    await page.resetIntercept?.().catch(() => {});
  }
}
