import { test } from 'node:test';
import assert from 'node:assert/strict';
import { providerLimitWait, runErrorText, threadBusy } from '../../src/node/workflow-run-error.js';

test('runErrorText takes the first task error and shortens it', () => {
  let tasks = new Map([['a', { status: 'error' }], ['b', { error: `  limit\n${'x'.repeat(600)} ` }]]);
  let text = runErrorText({ taskIds: ['a', 'b'] }, tasks);
  assert.ok(text.startsWith('limit x'));
  assert.equal(text.length, 400);
  assert.equal(runErrorText({ taskIds: ['a'] }, tasks), null);
});

test('providerLimitWait believes the marker of the newest task, never its text', () => {
  let run = { taskIds: ['a', 'b'] };
  let tasks = (first, last) => new Map([['a', first], ['b', last]]);
  let limit = { completedAt: 2, providerLimit: { until: 5 } };
  assert.equal(providerLimitWait(run, tasks({}, limit)), 3);
  assert.equal(providerLimitWait(run, tasks(limit, { error: 'usage limit' })), null);
  for (let error of [
    'AssertionError: rate limit middleware should answer 429',
    'expected usage limit banner to be visible',
    'gh: API rate limit exceeded',
    'toomanyrequests: You have reached your pull rate limit',
    'npm ERR! HTTP 429',
  ]) assert.equal(providerLimitWait(run, tasks({}, { error })), null, error);
  assert.equal(providerLimitWait({}, new Map()), null);
});

test('threadBusy asks for a short wait only when the thread is held by another writer', () => {
  let now = 1_000_000;
  assert.equal(threadBusy('thread-store conflict: thread 01a already has an active writer', now).retryAt, now + 30000);
  assert.equal(threadBusy('usage limit', now), null);
});
