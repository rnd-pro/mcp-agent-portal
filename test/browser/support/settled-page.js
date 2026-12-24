// Waits for a page to settle instead of waiting a fixed time. A page has settled once its document, fonts and requests
// have loaded, every timer due inside the observed window has run, no finite animation runs, and the value the test
// reads stays equal over several frames. The window is not waited for: while nothing else is pending the page's clock
// skips to the next timer, and in short steps when a frame loop runs, so a change one second after the load is still
// seen. Not on this clock: animations (their real end is awaited), workers, socket messages after the first, and what
// counts frames instead of time. The limit is an error.
const FRAMES = 5;
const LIMIT_MS = 20_000;
const FRAME_LOOP_STEP_MS = 100;

// Page script, installed before the page's own scripts: timers, frames, performance.now and Date.now on one clock that
// can skip idle time. A skipped timer keeps its ID and still runs as a task of its own.
const pageClock = `(() => {
  let native = {
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    now: performance.now.bind(performance),
    dateNow: Date.now,
  };
  let frames = new Set();
  let timers = new Map();
  let lastId = 0;
  let skipped = 0;
  let now = () => native.now() + skipped;
  performance.now = now;
  Date.now = () => Math.round(native.dateNow() + skipped);
  let start = (id, delay) => {
    let timer = timers.get(id);
    timer.due = now() + delay;
    timer.handle = native.setTimeout(() => run(id), delay);
  };
  let run = (id) => {
    let { callback, args, repeat } = timers.get(id);
    if (repeat === null) timers.delete(id);
    else start(id, repeat);
    callback.apply(window, args);
  };
  let add = (callback, delay, args, repeats) => {
    let ms = Math.max(0, Number(delay) || 0);
    lastId += 1;
    timers.set(lastId, {
      callback: typeof callback === 'function' ? callback : new Function(callback),
      args,
      repeat: repeats ? ms : null,
    });
    start(lastId, ms);
    return lastId;
  };
  let clear = (id) => {
    native.clearTimeout(timers.get(id)?.handle);
    timers.delete(id);
  };
  window.setTimeout = (callback, delay, ...args) => add(callback, delay, args, false);
  window.setInterval = (callback, delay, ...args) => add(callback, delay, args, true);
  window.clearTimeout = clear;
  window.clearInterval = clear;
  window.requestAnimationFrame = (callback) => {
    let id = native.requestAnimationFrame((time) => {
      frames.delete(id);
      callback(time + skipped);
    });
    frames.add(id);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    native.cancelAnimationFrame(id);
    frames.delete(id);
  };
  let next = (until) => [...timers].filter(([, timer]) => timer.due <= until).sort(([, a], [, b]) => a.due - b.due)[0];
  let frame = () => new Promise((resolve) => native.requestAnimationFrame(resolve));
  window.testClock = {
    now,
    pending: () => [
      document.readyState !== 'complete' && 'the document is loading',
      document.fonts.status !== 'loaded' && 'fonts are loading',
      document.getAnimations().some((animation) => animation.playState === 'running'
        && Number.isFinite(animation.effect?.getComputedTiming().endTime)) && 'an animation runs',
    ].filter(Boolean),
    missing: (shown) => Object.entries(shown)
      .filter(([selector, text]) => ![...document.querySelectorAll('pg-workspace:not([hidden]) ' + selector)]
        .some((element) => element.checkVisibility() && element.textContent.includes(text)))
      .map(([selector, text]) => 'not shown: ' + selector + (text && ' with "' + text + '"')),
    async skip(until) {
      let [id, timer] = next(until) ?? [];
      let looping = frames.size > 0 && now() < until;
      if (!timer && !looping) return false;
      let target = Math.min(timer?.due ?? until, looping ? now() + ${FRAME_LOOP_STEP_MS} : Infinity);
      skipped += Math.max(0, target - now());
      if (timer?.due <= target) {
        native.clearTimeout(timer.handle);
        timer.handle = native.setTimeout(() => run(id), 0);
      }
      await frame();
      return true;
    },
    async sample(read) {
      let first = JSON.stringify(read());
      for (let count = 1; count < ${FRAMES}; count += 1) {
        await frame();
        if (JSON.stringify(read()) !== first) return null;
      }
      return { value: JSON.parse(first ?? 'null') };
    },
  };
})()`;

/**
 * @typedef {object} SettleOptions
 * @property {string} read page expression with the value to measure
 * @property {number} windowMs page time in which every timer has to run: from the load, or from `since`
 * @property {number} [since] page time at which the window starts, see `now`
 * @property {Record<string, string>} [shown] text by selector: each has a visible element in the active workspace that
 *   contains the text, which proves that the state to measure is on screen; an empty text only asks for the element
 * @property {Set<string>} [routed] `page.held` or `page.failed`, which has to have an entry
 * @property {string} label what is measured, for the error
 */

/**
 * Follows the requests, sockets and timers of every document the page opens from now on.
 * @param {Awaited<ReturnType<typeof import('./chrome.js').launchChrome>>['page']} page
 */
export async function trackPage(page) {
  /** @type {Map<string, { url: string, loaderId?: string }>} */
  let pending = new Map();
  let started = 0;
  let documentId = '';
  let finish = ({ requestId }) => pending.delete(requestId);
  page.watch('Network.requestWillBeSent', ({ requestId, loaderId, request }) => {
    started += 1;
    pending.set(requestId, { url: request.url, loaderId });
  });
  page.watch('Network.loadingFinished', finish);
  page.watch('Network.loadingFailed', finish);
  // The Portal's sockets open with a snapshot: a socket is pending until its first message.
  page.watch('Network.webSocketCreated', ({ requestId, url }) => {
    started += 1;
    pending.set(requestId, { url });
  });
  page.watch('Network.webSocketFrameReceived', finish);
  page.watch('Network.webSocketClosed', finish);
  await page.send('Network.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: pageClock });

  /** Requests of the current document that are neither answered nor held by the test; worker scripts have no loader. */
  let openRequests = () => [...pending]
    .filter(([id, { loaderId = documentId }]) => loaderId === documentId && !page.held.has(id))
    .map(([, { url }]) => `no answer from ${url}`);

  let findPending = async () => [
    ...openRequests(),
    ...await page.evaluate('testClock.pending()'),
  ];

  return {
    /**
     * Loads the URL as a new document, also when only its hash differs from the current one.
     * @param {string} url
     */
    async open(url) {
      await page.send('Page.navigate', { url: 'about:blank' });
      pending.clear();
      ({ loaderId: documentId } = await page.send('Page.navigate', { url }));
    },
    /** @returns {Promise<number>} the page time, which includes the skipped idle time */
    now: () => page.evaluate('testClock.now()'),
    /**
     * The value of `read` once the page has settled; an error that names what is still pending after the limit.
     * @param {SettleOptions} options
     */
    async settle({ read, windowMs, since = 0, shown = {}, routed, label }) {
      let waiting = [];
      for (let deadline = Date.now() + LIMIT_MS; Date.now() < deadline;) {
        let before = started;
        let blocked = await findPending();
        if (blocked.length) {
          waiting = blocked;
          await page.delay(20);
          continue;
        }
        if (await page.evaluate(`testClock.skip(${since + windowMs})`)) {
          waiting = ['timers of the page keep starting'];
          continue;
        }
        let sample = await page.evaluate(`testClock.sample(() => (${read}))`);
        waiting = await findPending();
        waiting.push(...await page.evaluate(`testClock.missing(${JSON.stringify(shown)})`));
        if (routed?.size === 0) waiting.push('no request was held or failed');
        if (!sample) waiting.push('the measured value still changes');
        if (!waiting.length && started === before) return sample.value;
        await page.delay(20);
      }
      throw new Error(`${label}: the page did not settle within ${LIMIT_MS} ms: ${waiting.join('; ')}`);
    },
  };
}
