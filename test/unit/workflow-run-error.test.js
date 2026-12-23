import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endedOnProviderLimit, quotaExhaustion, runErrorText, threadBusy } from '../../src/node/workflow-run-error.js';

test('runErrorText takes the first task error and shortens it', () => {
  let tasks = new Map([['a', { status: 'error' }], ['b', { error: `  limit\n${'x'.repeat(600)} ` }]]);
  let text = runErrorText({ taskIds: ['a', 'b'] }, tasks);
  assert.ok(text.startsWith('limit x'));
  assert.equal(text.length, 400);
  assert.equal(runErrorText({ taskIds: ['a'] }, tasks), null);
});

test('quotaExhaustion holds a card for minutes only, whatever time the text names', () => {
  let now = new Date(2026, 11, 17, 12, 30).getTime();
  for (let text of [
    "You've hit your usage limit. Try again at 2:44 PM.",
    'rate limit',
    'Individual quota reached. Resets in 2h43m43s.',
    'provider antigravity cooling down after a rate limit until 2026-12-21T15:19:00.000Z',
  ]) assert.equal(quotaExhaustion(text, now).retryAt, now + 15 * 60000, text);
  assert.equal(quotaExhaustion('thread-store conflict', now), null);
});

test('endedOnProviderLimit believes the marker of the newest task, never its text', () => {
  let run = { taskIds: ['a', 'b'] };
  let tasks = (first, last) => new Map([['a', first], ['b', last]]);
  let limit = { providerLimit: { until: 5 } };
  assert.equal(endedOnProviderLimit(run, tasks({}, limit)), true);
  assert.equal(endedOnProviderLimit(run, tasks(limit, { error: 'usage limit' })), false);
  for (let error of [
    'AssertionError: rate limit middleware should answer 429',
    'expected usage limit banner to be visible',
    'gh: API rate limit exceeded',
    'toomanyrequests: You have reached your pull rate limit',
    'npm ERR! HTTP 429',
  ]) assert.equal(endedOnProviderLimit(run, tasks({}, { error })), false, error);
  assert.equal(endedOnProviderLimit({}, new Map()), false);
});

test('threadBusy asks for a short wait only when the thread is held by another writer', () => {
  let now = 1_000_000;
  assert.equal(threadBusy('thread-store conflict: thread 01a already has an active writer', now).retryAt, now + 30000);
  assert.equal(threadBusy('usage limit', now), null);
});
