import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createChatRequests } from '../../web/panels/AgentChat/chat-requests.js';

describe('chat request guards', () => {
  it('makes every request of the previous chat view stale and aborted', () => {
    let requests = createChatRequests();
    let viewOne = requests.open('one', 'alpha');
    let pull = requests.pull('one');
    let older = requests.older('one');

    let viewTwo = requests.open('two', 'alpha');

    for (let ticket of [viewOne, pull, older]) {
      assert.equal(ticket.isCurrent(), false);
      assert.equal(ticket.signal.aborted, true);
    }
    assert.equal(viewTwo.isCurrent(), true);
    assert.equal(viewTwo.signal.aborted, false);
  });

  it('keeps the first visit stale after A, B, A', () => {
    let requests = createChatRequests();
    let firstVisit = requests.open('one', 'alpha');
    requests.open('two', 'alpha');
    let secondVisit = requests.open('one', 'alpha');

    assert.equal(firstVisit.key, secondVisit.key);
    assert.equal(firstVisit.isCurrent(), false);
    assert.equal(secondVisit.isCurrent(), true);
    assert.equal(requests.isOpen('one'), true);
  });

  it('puts the project into the request scope', () => {
    let requests = createChatRequests();
    let inAlpha = requests.open('one', 'alpha');
    let inBeta = requests.open('one', 'beta');

    assert.notEqual(inAlpha.key, inBeta.key);
    assert.match(requests.pull('one').key, /"beta","chat","agent-chat","pull:one"/);
  });

  it('gives no ticket for a chat that is not open', () => {
    let requests = createChatRequests();
    requests.open('two', 'alpha');

    assert.equal(requests.pull('one'), null);
    assert.equal(requests.older('one'), null);
    assert.equal(requests.isOpen('one'), false);
    assert.equal(requests.isOpen(null), false);
    requests.open(null, 'alpha');
    assert.equal(requests.isOpen(null), false);
  });

  it('lets the latest pull win', () => {
    let requests = createChatRequests();
    requests.open('one', 'alpha');
    let first = requests.pull('one');
    let second = requests.pull('one');

    assert.equal(first.isCurrent(), false);
    assert.equal(first.signal.aborted, true);
    assert.equal(second.isCurrent(), true);
  });

  it('drops an older page once the window it was asked for is replaced', () => {
    let requests = createChatRequests();
    requests.open('one', 'alpha');
    let older = requests.older('one');
    let pull = requests.pull('one');

    assert.equal(older.isCurrent(), true);
    requests.windowReplaced();
    assert.equal(older.isCurrent(), false);
    assert.equal(pull.isCurrent(), true);
  });

  it('aborts everything on dispose', () => {
    let requests = createChatRequests();
    let view = requests.open('one', 'alpha');
    let pull = requests.pull('one');
    requests.dispose();

    assert.equal(view.signal.aborted, true);
    assert.equal(pull.isCurrent(), false);
    assert.equal(requests.isOpen('one'), false);
  });
});
