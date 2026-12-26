import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  replyPending,
  storeUnsentReply,
  takeUnsentReply,
} from '../../web/services/workflow-reply-hand-over.js';

test('unsent answer returns only to the card it was written for, and only once', () => {
  storeUnsentReply('b1', 'card-a', 'answer for a');
  assert.equal(takeUnsentReply('b1', 'card-b'), '');
  assert.equal(takeUnsentReply('b2', 'card-a'), '');
  assert.equal(takeUnsentReply('b1', 'card-a'), 'answer for a');
  assert.equal(takeUnsentReply('b1', 'card-a'), '');
});

test('an empty answer is not stored', () => {
  storeUnsentReply('b1', 'card-c', '');
  assert.equal(takeUnsentReply('b1', 'card-c'), '');
});

test('a reply in flight is recorded page-wide so it is never sent twice', () => {
  replyPending.add('card-d');
  assert.equal(replyPending.has('card-d'), true);
  replyPending.delete('card-d');
  assert.equal(replyPending.has('card-d'), false);
});
