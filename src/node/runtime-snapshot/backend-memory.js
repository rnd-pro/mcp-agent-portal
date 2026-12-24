// The backend process's own memory, read on the app thread when a sample is joined. The sampler worker's heap is a
// different heap, so the worker's figures never stand for this process. Each value has its own reader and its own
// failure: one that cannot be read is reported as unknown with its reason, never as zero.
import v8 from 'node:v8';

import { reading } from './snapshot.js';

const MB = 1024 * 1024;

const LABELS = {
  heapUsedBytes: 'heap in use',
  heapLimitBytes: 'heap limit',
  rssBytes: 'whole-process memory',
  chatWritesWaiting: 'chat writes waiting',
};

/**
 * @typedef {object} BackendMemoryReaders
 * @property {() => number|null} heapUsedBytes V8 heap in use on the app thread
 * @property {() => number|null} heapLimitBytes V8 heap limit: the old-generation limit that ends the process when reached
 * @property {() => number|null} rssBytes resident memory of the whole process, the sampler worker included
 * @property {() => number|null} chatWritesWaiting chat files whose newest state is not on disk yet
 */

/**
 * The readers of this process. Chat writes are unknown where no state graph runs in this process.
 * @param {{chatWritesPending: () => number|null}|null} stateGraph
 * @returns {BackendMemoryReaders}
 */
export function backendMemoryReaders(stateGraph) {
  return {
    heapUsedBytes: () => process.memoryUsage().heapUsed,
    heapLimitBytes: () => v8.getHeapStatistics().heap_size_limit,
    rssBytes: () => process.memoryUsage().rss,
    chatWritesWaiting: () => {
      if (!stateGraph) throw new Error('no state graph in this process');
      return stateGraph.chatWritesPending();
    },
  };
}

/**
 * @param {BackendMemoryReaders} readers
 * @param {number} at epoch ms of the reading
 * @param {(error: unknown, what: string) => string} explain turns a failure into its reason
 * @returns {{heapUsed: import('./snapshot.js').Reading, heapLimit: import('./snapshot.js').Reading, rss: import('./snapshot.js').Reading, chatWritesWaiting: import('./snapshot.js').Reading}}
 */
export function readBackendMemory(readers, at, explain) {
  let read = (key, convert, unit) => {
    try {
      let raw = readers[key]();
      if (!Number.isFinite(raw) || raw < 0) throw new Error('value is not a finite count');
      return reading(convert(raw), unit, at);
    } catch (error) {
      return reading(null, unit, null, explain(error, LABELS[key]));
    }
  };
  let toMb = bytes => Math.round(bytes / MB);
  return {
    heapUsed: read('heapUsedBytes', toMb, 'MB'),
    heapLimit: read('heapLimitBytes', toMb, 'MB'),
    rss: read('rssBytes', toMb, 'MB'),
    chatWritesWaiting: read('chatWritesWaiting', value => value, 'chat writes'),
  };
}
