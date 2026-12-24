// Dependency-free browser driver for the browser checks: a local headless Chrome (muted, temporary profile)
// over the DevTools protocol through the existing `ws` dependency. CHROME_PATH selects the browser binary,
// otherwise a test browser from the Puppeteer cache comes before an installed browser;
// the debugging port is always a free one.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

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
 * CHROME_PATH, then the test browser, then an installed browser.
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
  return findTestingChrome(env, target) ?? candidates.find((file) => fs.existsSync(file)) ?? null;
}

let delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(read, timeoutMs, label) {
  let started = Date.now();
  while (Date.now() - started < timeoutMs) {
    let value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * The debugging port once Chrome answers on it: the free port Chrome chose and wrote to its profile.
 * @param {string} profile
 */
async function readDebugPort(profile) {
  let portFile = path.join(profile, 'DevToolsActivePort');
  let port = fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n')[0];
  if (!port) return null;
  try {
    let response = await fetch(`http://127.0.0.1:${port}/json/version`);
    return response.ok ? port : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} executable
 */
export async function launchChrome(executable) {
  let profile = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-browser-check-'));
  let chrome = spawn(executable, [
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--use-mock-keychain',
    '--password-store=basic',
    'about:blank',
  ], {
    stdio: [
      'ignore',
      'ignore',
      'pipe',
    ],
    // The test preload moves HOME to a temporary folder; Chrome on macOS does not start its debugging endpoint
    // without the account home, and it only writes into the temporary profile given above.
    env: {
      ...process.env,
      HOME: os.userInfo().homedir,
    },
  });
  let stderr = '';
  chrome.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-2000);
  });
  let close = async () => {
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill();
      await new Promise((resolve) => chrome.once('exit', resolve));
    }
    fs.rmSync(profile, {
      recursive: true,
      force: true,
      maxRetries: 5,
    });
  };
  try {
    let port = await waitFor(() => readDebugPort(profile), 30000, 'Chrome');
    let targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    let pageTarget = targets.find((target) => target.type === 'page');
    let page = await connectPage(pageTarget.webSocketDebuggerUrl);
    return {
      pid: chrome.pid,
      page,
      async close() {
        page.close();
        await close();
      },
    };
  } catch (error) {
    let exit = chrome.exitCode ?? chrome.signalCode;
    await close();
    throw new Error(`${error.message}${exit === null ? '' : ` (Chrome exited: ${exit})`}\n${stderr}`);
  }
}

/**
 * One page over the DevTools protocol: commands, page evaluation, viewport and request interception.
 * @param {string} url
 */
async function connectPage(url) {
  let socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  let nextId = 0;
  let pending = new Map();
  let listeners = new Map();
  let watchers = new Map();
  socket.on('message', (raw) => {
    let message = JSON.parse(String(raw));
    if (message.id && pending.has(message.id)) {
      let { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method) {
      listeners.get(message.method)?.(message.params);
      for (let watcher of watchers.get(message.method) ?? []) watcher(message.params);
    }
  });
  let send = (method, params = {}) => new Promise((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, { resolve, reject });
    socket.send(JSON.stringify({ id: nextId, method, params }));
  });
  /** @type {(request: { url: string, method: string }) => 'continue' | 'hold' | 'fail'} */
  let route = () => 'continue';
  /** @type {Set<string>} network IDs of the requests kept open and of those answered with 500 */
  let held = new Set();
  let failed = new Set();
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
      listeners.set(method, listener);
    },
    /**
     * @param {string} method DevTools event; adds a listener beside the one of `on`
     * @param {(params: any) => void} watcher
     */
    watch(method, watcher) {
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
      socket.close();
    },
  };
}
