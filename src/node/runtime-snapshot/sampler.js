// The one 60-second check of the runtime snapshot. Readings run in a worker thread so that a slow host command never
// blocks the app; one request is in flight at a time. A worker that fails or does not answer in time is replaced at
// a later tick, once it has exited: a command that cannot be killed keeps one thread, never one more at each tick.
// The last reading stays available with its own time and the reason.
// A subscriber that throws is logged; the other subscribers and the next check go on.
import { Worker } from 'node:worker_threads';

import { reportFailure } from './failure.js';
import { clock } from './snapshot.js';

const SAMPLE_INTERVAL_MS = 60_000;
const SAMPLE_TIMEOUT_MS = 20_000;

/**
 * @typedef {object} SampleReading
 * @property {object} host host signals (agent-pool host-signals.js)
 * @property {number} readAt epoch ms of the host reading
 * @property {object[]|null} rows process rows (process-identity.js); null when the process table was not read
 * @property {number|null} tableReadAt epoch ms of the process table; null when it was not read
 * @property {string|null} tableError why the process table was not read, without private details
 * @property {number} durationMs time the readers took inside the worker
 */

/**
 * @param {object} [options]
 * @param {number} [options.intervalMs]
 * @param {number} [options.timeoutMs]
 * @param {() => {on: Function, postMessage: Function, terminate: Function, unref: Function}} [options.createWorker]
 * @param {() => number} [options.now]
 * @returns {{start: () => void, stop: () => void, tick: () => void, latest: () => SampleReading|null, failure: () => string|null, subscribe: (listener: (reading: SampleReading) => void) => () => void, subscribeChecks: (listener: () => void) => () => void}}
 */
export function createRuntimeSampler({
  intervalMs = SAMPLE_INTERVAL_MS,
  timeoutMs = SAMPLE_TIMEOUT_MS,
  createWorker = () => new Worker(new URL('./sampler-worker.js', import.meta.url)),
  now = () => Date.now(),
} = {}) {
  let worker = null;
  let ending = null;
  let timer = null;
  let pending = null;
  let last = null;
  let failureText = null;
  let listeners = new Set();
  let checkListeners = new Set();

  function notify(targets, value) {
    for (let listener of [...targets]) {
      try {
        listener(value);
      } catch (error) {
        reportFailure('a subscriber failed', error);
      }
    }
  }

  function fail(reason) {
    if (pending) clearTimeout(pending.timer);
    pending = null;
    failureText = `${reason} (${clock(now())})`;
    notify(checkListeners);
  }

  function stopWorker() {
    if (!worker) return;
    ending = worker;
    worker = null;
    ending.terminate();
  }

  function spawn() {
    let next = createWorker();
    next.on('message', message => {
      if (next !== worker) return;
      onMessage(message);
    });
    next.on('error', error => {
      if (next !== worker) return;
      ending = worker;
      worker = null;
      fail(reportFailure('sampler worker stopped', error));
    });
    next.on('exit', code => {
      if (next === ending) ending = null;
      if (next !== worker) return;
      worker = null;
      if (pending) fail(`sampler worker exited with code ${code}`);
    });
    next.unref();
    return next;
  }

  function onMessage(message) {
    if (!pending) return;
    if (message.error) {
      fail(reportFailure('reader failed', message.error));
      return;
    }
    clearTimeout(pending.timer);
    pending = null;
    last = {
      host: message.host,
      readAt: message.hostReadAt,
      rows: message.rows,
      tableReadAt: message.tableReadAt,
      tableError: message.tableError ? reportFailure('process table not read', message.tableError) : null,
      durationMs: message.durationMs,
    };
    failureText = last.tableError;
    notify(listeners, last);
    notify(checkListeners);
  }

  function tick() {
    if (pending) return;
    if (ending) {
      fail('the previous sampler worker has not ended yet');
      return;
    }
    try {
      worker ??= spawn();
    } catch (error) {
      fail(reportFailure('sampler worker did not start', error));
      return;
    }
    pending = {
      timer: setTimeout(() => {
        stopWorker();
        fail(`no reading within ${timeoutMs / 1000} s; the sampler restarts once its worker has ended`);
      }, timeoutMs),
    };
    pending.timer.unref();
    worker.postMessage('sample');
  }

  return {
    start() {
      if (timer) return;
      tick();
      timer = setInterval(tick, intervalMs);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = null;
      if (pending) clearTimeout(pending.timer);
      pending = null;
      stopWorker();
    },
    tick,
    latest: () => last,
    failure: () => failureText,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // Told at the end of every check, also of one that gave no reading.
    subscribeChecks(listener) {
      checkListeners.add(listener);
      return () => checkListeners.delete(listener);
    },
  };
}
