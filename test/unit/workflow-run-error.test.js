import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quotaExhaustion, runErrorText, threadBusy } from '../../src/node/workflow-run-error.js';

test('runErrorText takes the first task error and shortens it', () => {
  let tasks = new Map([['a', { status: 'error' }], ['b', { error: `  limit\n${'x'.repeat(600)} ` }]]);
  let text = runErrorText({ taskIds: ['a', 'b'] }, tasks);
  assert.ok(text.startsWith('limit x'));
  assert.equal(text.length, 400);
  assert.equal(runErrorText({ taskIds: ['a'] }, tasks), null);
});

test('quotaExhaustion reads the provider reset time and ignores other errors', () => {
  let now = new Date(2026, 11, 17, 12, 30).getTime();
  let hit = quotaExhaustion("You've hit your usage limit. Try again at 2:44 PM.", now);
  assert.equal(hit.retryAt, new Date(2026, 11, 17, 14, 44).getTime() + 60000);
  let nextDay = quotaExhaustion('usage limit, try again at 9:05 AM', now);
  assert.equal(nextDay.retryAt, new Date(2026, 11, 18, 9, 5).getTime() + 60000);
  assert.equal(quotaExhaustion('rate limit', now).retryAt, now + 30 * 60000);
  let relative = quotaExhaustion('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h43m43s.', now);
  assert.equal(relative.retryAt, now + ((2 * 3600) + (43 * 60) + 43) * 1000 + 60000);
  let isoUntil = quotaExhaustion('provider antigravity cooling down after a rate limit until 2026-12-21T15:19:00.000Z', Date.parse('2026-12-21T12:35:00.000Z'));
  assert.equal(isoUntil.retryAt, Date.parse('2026-12-21T15:19:00.000Z') + 60000);
  assert.equal(quotaExhaustion('thread-store conflict', now), null);
});

test('threadBusy asks for a short wait only when the thread is held by another writer', () => {
  let now = 1_000_000;
  assert.equal(threadBusy('thread-store conflict: thread 01a already has an active writer', now).retryAt, now + 30000);
  assert.equal(threadBusy('usage limit', now), null);
});
