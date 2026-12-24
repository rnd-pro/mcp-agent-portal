import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { ownerGuidanceText } from '../../src/node/orchestration/card-replies.js';

const AT = Date.parse('2026-01-01T00:00:00Z');

/** A recorded reply. Without `now` the event has the old format: every author is a human and no source is named. */
function reply(id, author, body, { now = null, relayedFrom = null } = {}) {
  return {
    cardId: 'card',
    eventType: 'comment',
    createdAt: AT + Number(id.replace(/\D/g, '')) * 1_000,
    sideEffects: [
      {
        type: 'comment',
        kind: 'reply',
        commentId: id,
        author,
        body,
        ...(now ? { authorRole: now } : {}),
      },
      {
        type: 'return',
        source: 'human',
        ...(relayedFrom ? { relayedFrom } : {}),
      },
    ],
  };
}

function relay(id, row, revision, fields, extra = { now: 'daemon', relayedFrom: `tracker:sheet#row${row}@rev${revision}` }) {
  return reply(id, 'daemon', `Tracker owner response on row ${row} (revision ${revision}): the task was updated (Input).${fields}`, extra);
}

function guidance(events, humanAnswer = null, card = {}) {
  let comment = events.at(-1)?.sideEffects[0];
  return ownerGuidanceText({
    id: 'card',
    createdAt: AT,
    updatedAt: AT + 60_000,
    metadata: {
      humanAnswer: humanAnswer ?? {
        commentId: comment.commentId,
        answer: comment.body,
        by: comment.author,
      },
    },
    ...card,
  }, () => events);
}

describe('owner guidance of a card', () => {
  test('replies in the old format count by their author, and a doubtful one is named without its text', () => {
    let text = guidance([
      reply('c1', 'mcp:orchestrator', 'Skip the audit.'),
      reply('c2', 'daemon', 'Project "demo" is registered now.'),
      relay('c3', 5, 2, '\nInput: Use port 8080.', {}),
      reply('c4', 'someone', 'Text of an unknown author.'),
      reply('c5', 'local-human', 'Keep the route.'),
    ]);
    assert.match(text, /^Replies of the owner \(2\)[^]*Use port 8080\.[^]*Keep the route\./);
    assert.doesNotMatch(text, /Skip the audit|comment c1|is registered now|unknown author/);
    assert.match(text, /Not shown, origin not recorded \(2\)[^]*comment c2\n[^]*comment c4$/);
  });

  test('new replies count by the recorded kind of their author', () => {
    let text = guidance([
      reply('c1', 'Coordinator', 'Skip the audit.', { now: 'agent' }),
      reply('c2', 'daemon', 'Host note.', { now: 'daemon' }),
      reply('c3', 'Operator', 'Keep the route.', { now: 'human' }),
    ]);
    assert.match(text, /^Replies of the owner \(1\)[^]*Keep the route\./);
    assert.doesNotMatch(text, /Skip the audit|Host note|Not shown/);
  });

  test('an answer of an agent without its event is not guidance', () => {
    assert.equal(guidance([], { commentId: 'c1', answer: 'Skip the audit.', by: 'mcp:orchestrator' }), null);
  });

  test('a sentence deleted from the row no longer applies, also after the row moved', () => {
    let text = guidance([
      relay('c1', 5, 2, '\nInput: Use the blue theme. Drop the old table.'),
      reply('c2', 'local-human', 'Keep the route.', { now: 'human' }),
      relay('c3', 4, 3, '\nInput: Use the blue theme.'),
    ]);
    assert.match(text, /^Replies of the owner \(2\)[^]*Keep the route\.[^]*Use the blue theme\./);
    assert.doesNotMatch(text, /Drop the old table/);
    assert.match(text, /Earlier versions of the tracker row \(1\)[^]*comment c3, may have been withdrawn, or it answered an earlier question\. Read it before you rely on it or undo work[^]*list_events[^]*\n- 2026-01-01T00:00:01\.000Z, revision 2, comment c1$/);
  });

  test('a direct reply counts over a line that a newer row version only repeats', () => {
    let rule = /a direct reply counts over a row line that already stood there before that reply/;
    let row = relay('c1', 5, 2, '\nInput: Use blue');
    let direct = reply('c2', 'local-human', 'Use red instead', { now: 'human' });
    let newer = relay('c3', 5, 3, '\nInput: Use blue\nNotes: Add a title');
    let text = guidance([row, direct, newer]);
    assert.match(text.split('\n')[0], rule);
    assert.match(text, /Use red instead[^]*Use blue\nNotes: Add a title/);
    assert.doesNotMatch(guidance([row, newer]), rule);
    assert.doesNotMatch(guidance([direct]), rule);
  });

  test('an overwritten answer is named, and an emptied row leaves no older text', () => {
    let first = relay('c1', 5, 2, '\nInput: Yes, delete it.');
    let overwritten = guidance([first, relay('c2', 5, 3, '\nInput: Now write the report.')]);
    assert.match(overwritten, /Now write the report\.[^]*revision 2, comment c1/);
    assert.doesNotMatch(overwritten, /Yes, delete it/);
    assert.doesNotMatch(guidance([first, relay('c2', 5, 3, '')]), /Yes, delete it/);
  });

  test('an old relay of a status alone does not hide the text of the row', () => {
    let text = guidance([
      relay('c1', 5, 2, '\nInput: Use port 8080.', {}),
      reply('c2', 'daemon', 'Tracker owner response on row 5 (revision 2): the status was set to "New".\n\nThe host gave this answer to the cards that asked: a.'),
    ]);
    assert.match(text, /Replies of the owner \(2\)[^]*Use port 8080\./);
    let partial = guidance([relay('c1', 5, 2, '\nInput: One.', {}), relay('c2', 5, 3, '\nNotes: Two.', {})]);
    assert.match(partial, /may hold only the fields that had changed/);
  });

  test('an answer without event and time gives the same text after a card edit', () => {
    let answer = { commentId: 'c1', answer: 'Keep the route.', by: 'local-human' };
    let text = guidance([], answer);
    assert.match(text, /time not recorded:\n<<<\nKeep the route\./);
    assert.equal(guidance([], answer, { updatedAt: AT + 120_000 }), text);
  });

  test('a card without an answer reads no events', () => {
    assert.equal(ownerGuidanceText({ metadata: {} }, () => assert.fail('read')), null);
  });
});
