import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { backendMemoryReaders, readBackendMemory } from '../../src/node/runtime-snapshot/backend-memory.js';
import { createRuntimeSnapshotService } from '../../src/node/runtime-snapshot/index.js';
import { renderRuntimeSnapshotText } from '../../src/node/runtime-snapshot/snapshot.js';

const MB = 1024 * 1024;
const explain = (error, what) => `${what} not readable (${error.message})`;

function fakeSampler() {
  return {
    subscribe: () => () => {},
    subscribeChecks: () => () => {},
    failure: () => null,
    latest: () => null,
    start() {},
    stop() {},
  };
}

function serviceWith(backendReaders) {
  return createRuntimeSnapshotService({
    sampler: fakeSampler(),
    identity: () => null,
    appStatus: () => null,
    ledgerDir: () => '/nonexistent-ledger-for-test',
    recordsFile: () => '/nonexistent-records-for-test',
    backendReaders,
  });
}

describe('backend memory reading', () => {
  it('shows heap in use, the heap limit, the whole process and the waiting chat writes', () => {
    let memory = readBackendMemory({
      heapUsedBytes: () => 300 * MB,
      heapLimitBytes: () => 4192 * MB,
      rssBytes: () => 1100 * MB,
      chatWritesWaiting: () => 3,
    }, 1000, explain);

    assert.equal(memory.heapUsed.value, 300);
    assert.equal(memory.heapLimit.value, 4192);
    assert.equal(memory.rss.value, 1100);
    assert.equal(memory.chatWritesWaiting.value, 3);
    assert.equal(memory.heapUsed.at, 1000);
    assert.equal(memory.heapUsed.reason, null);
  });

  it('a reader that throws is unknown with its reason for that value only, never zero', () => {
    let memory = readBackendMemory({
      heapUsedBytes: () => 300 * MB,
      heapLimitBytes: () => { throw new Error('no statistics'); },
      rssBytes: () => Number.NaN,
      chatWritesWaiting: () => 0,
    }, 1000, explain);

    assert.equal(memory.heapUsed.value, 300);
    assert.equal(memory.heapLimit.value, null);
    assert.equal(memory.heapLimit.reason, 'heap limit not readable (no statistics)');
    assert.equal(memory.rss.value, null);
    assert.match(memory.rss.reason, /whole-process memory not readable/);
    assert.equal(memory.chatWritesWaiting.value, 0);
  });

  it('chat writes are unknown in a process without a state graph', () => {
    let memory = readBackendMemory(backendMemoryReaders(null), 1000, explain);

    assert.equal(memory.chatWritesWaiting.value, null);
    assert.match(memory.chatWritesWaiting.reason, /no state graph in this process/);
    assert.equal(typeof memory.heapUsed.value, 'number');
  });
});

describe('backend memory in the runtime snapshot', () => {
  it('the status text shows the backend values, and an unreadable value shows its reason', () => {
    let service = serviceWith(() => ({
      heapUsedBytes: () => 512 * MB,
      heapLimitBytes: () => 4192 * MB,
      rssBytes: () => 900 * MB,
      chatWritesWaiting: () => 2,
    }));
    let text = renderRuntimeSnapshotText(service.current(), Date.now());
    assert.match(text, /Backend process: heap in use 0\.5 GB \(\d\d:\d\d:\d\dZ\) of limit 4\.1 GB \(\d\d:\d\d:\d\dZ\); whole process including the sampler worker 0\.9 GB \(\d\d:\d\d:\d\dZ\); chat writes waiting 2 \(\d\d:\d\d:\d\dZ\)/);

    let failing = serviceWith(() => ({
      heapUsedBytes: () => { throw Object.assign(new Error('gone'), { code: 'EACCES' }); },
      heapLimitBytes: () => 4192 * MB,
      rssBytes: () => 900 * MB,
      chatWritesWaiting: () => 0,
    }));
    let failingText = renderRuntimeSnapshotText(failing.current(), Date.now());
    assert.match(failingText, /Backend process: heap in use unknown \(heap in use not readable \(EACCES\)\)/);
    assert.match(failingText, /chat writes waiting 0/);
  });

  it('a snapshot without a sample still carries the backend values', () => {
    let service = serviceWith(() => ({
      heapUsedBytes: () => 100 * MB,
      heapLimitBytes: () => 4192 * MB,
      rssBytes: () => 200 * MB,
      chatWritesWaiting: () => 7,
    }));
    let snapshot = service.current();
    assert.equal(snapshot.backend.chatWritesWaiting.value, 7);
    assert.equal(snapshot.backend.heapLimit.value, 4192);
  });
});
