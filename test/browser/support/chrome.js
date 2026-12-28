// Browser checks use the provisioned Playwright Chromium and its CDP session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { managedPlaywrightStatus, resolveManagedPlaywright } from '../../../src/node/browser/managed-playwright.js';

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const MAC_APP = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
// Chrome for Testing executables inside one `<platform>-<version>` folder of the Puppeteer cache.
const TESTING_EXECUTABLES = {
  'darwin-arm64': [
    `chrome-mac-arm64/${MAC_APP}`,
    `chrome-mac-x64/${MAC_APP}`,
  ],
  'darwin-x64': [
    `chrome-mac-x64/${MAC_APP}`,
  ],
  'linux-x64': [
    'chrome-linux64/chrome',
  ],
};

/**
 * @param {string} file
 */
function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The newest complete Chrome for Testing in the Puppeteer cache. The default cache is below the account home,
 * because the test preload moves HOME.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} target `<platform>-<arch>`
 */
function findTestingChrome(env, target) {
  let cache = path.join(env.PUPPETEER_CACHE_DIR || path.join(os.userInfo().homedir, '.cache', 'puppeteer'), 'chrome');
  if (!fs.existsSync(cache)) return null;
  let version = (folder) => folder.slice(folder.lastIndexOf('-') + 1);
  return fs.readdirSync(cache)
    .sort((a, b) => version(b).localeCompare(version(a), 'en', { numeric: true }))
    .flatMap((folder) => (TESTING_EXECUTABLES[target] ?? []).map((file) => path.join(cache, folder, file)))
    .find(isExecutable) ?? null;
}

/**
 * The managed browser for runs, or the supplied discovery candidates for explicit environments.
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.target] `<platform>-<arch>`
 * @param {string[]} [options.candidates] installed browsers, in order of preference
 * @returns {string | null}
 */
export function findChrome({
  env = process.env,
  target = `${process.platform}-${process.arch}`,
  candidates = CHROME_CANDIDATES,
} = {}) {
  if (env.CHROME_PATH && fs.existsSync(env.CHROME_PATH)) return env.CHROME_PATH;
  if (env === process.env) {
    let managed = managedPlaywrightStatus();
    if (managed.available) return managed.browserExecutable;
    if (env.PORTAL_BROWSER_GATE_HANDOFF) return resolveManagedPlaywright().browserExecutable;
    return null;
  }
  return findTestingChrome(env, target) ?? candidates.find((file) => fs.existsSync(file)) ?? null;
}

let delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} executable
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 */
export async function launchChrome(executable, {
  signal,
} = {}) {
  let managed = resolveManagedPlaywright();
  if (executable !== managed.browserExecutable) {
    throw new Error('The regression harness requires the provisioned Playwright Chromium executable.');
  }
  let session = await managed.launch({
    headless: true,
  }, {
    signal,
  });
  let closing;
  let close = () => {
    closing ??= session.close();
    return closing;
  };
  try {
    session.signal.throwIfAborted();
    let context = await session.browser.newContext();
    let target = await context.newPage();
    let cdp = await context.newCDPSession(target);
    let page = await connectPage(cdp, session.touch);
    session.signal.throwIfAborted();
    return {
      page,
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([
        error,
        cleanupError,
      ], 'Managed browser initialization and cleanup failed.');
    }
    throw error;
  }
}

/**
 * One page over the DevTools protocol: commands, page evaluation, viewport and request interception.
 * @param {{
 *   on: (method: string, listener: (params: any) => void) => unknown,
 *   send: (method: string, params: object) => Promise<any>,
 *   detach: () => Promise<void>,
 * }} cdp
 * @param {() => void} touch
 */
async function connectPage(cdp, touch) {
  let listeners = new Map();
  let watchers = new Map();
  let subscribed = new Set();
  let subscribe = (method) => {
    if (subscribed.has(method)) return;
    subscribed.add(method);
    cdp.on(method, (params) => {
      touch();
      listeners.get(method)?.(params);
      for (let watcher of watchers.get(method) ?? []) watcher(params);
    });
  };
  let send = (method, params = {}) => {
    touch();
    return cdp.send(method, params);
  };
  /** @type {(request: { url: string, method: string }) => 'continue' | 'hold' | 'fail'} */
  let route = () => 'continue';
  /** @type {Set<string>} network IDs of the requests kept open and of those answered with 500 */
  let held = new Set();
  let failed = new Set();
  subscribe('Fetch.requestPaused');
  listeners.set('Fetch.requestPaused', ({ requestId, networkId, request }) => {
    let decision = route(request);
    if (decision === 'hold') held.add(networkId);
    else if (decision === 'fail') {
      failed.add(networkId);
      send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 500,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ error: 'browser check: injected failure' })).toString('base64'),
      }).catch(() => {});
    } else {
      send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
  });
  await send('Page.enable');
  await send('Runtime.enable');
  return {
    send,
    delay,
    held,
    failed,
    /**
     * @param {string} method DevTools event; one listener per event
     * @param {(params: any) => void} listener
     */
    on(method, listener) {
      subscribe(method);
      listeners.set(method, listener);
    },
    /**
     * @param {string} method DevTools event; adds a listener beside the one of `on`
     * @param {(params: any) => void} watcher
     */
    watch(method, watcher) {
      subscribe(method);
      watchers.set(method, [...(watchers.get(method) ?? []), watcher]);
    },
    async evaluate(expression) {
      let result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
    async viewport(width, height) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    },
    async open(url, settleMs) {
      await send('Page.navigate', { url });
      await delay(settleMs);
    },
    /**
     * Routes matching requests (URL glob patterns) through `decide`; held requests stay pending until reset.
     * @param {string[]} patterns
     * @param {(request: { url: string, method: string }) => 'continue' | 'hold' | 'fail'} decide
     */
    async intercept(patterns, decide) {
      route = decide;
      await send('Fetch.enable', { patterns: patterns.map((urlPattern) => ({ urlPattern })) });
    },
    async resetIntercept() {
      route = () => 'continue';
      held.clear();
      failed.clear();
      await send('Fetch.disable');
    },
    close() {
      return cdp.detach();
    },
  };
}
