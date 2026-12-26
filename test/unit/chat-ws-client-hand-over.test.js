import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

globalThis.location = { href: 'http://127.0.0.1:1/' };

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances = [];
  readyState = 0;
  sent = [];
  closed = false;
  onopen = null;
  onclose = null;
  constructor() {
    super();
    FakeSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
    this.dispatchEvent(new Event('open'));
  }
  receive(method, params) {
    this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ method, params }) }));
  }
}

globalThis.WebSocket = FakeSocket;
const { ChatWsClient } = await import('../../web/services/chat-ws-client.js');

beforeEach(() => {
  FakeSocket.instances.length = 0;
});

test('a handed-over send that is still connecting keeps the socket until it is accepted, then the socket closes', async () => {
  let client = new ChatWsClient({});
  let accepted = 0;
  let release = client.holdForHandOver();
  let sending = client.send('c1', 'hello', {}, null, {
    onAccepted: () => {
      accepted += 1;
      release();
    },
  });
  let socket = FakeSocket.instances.at(-1);

  client.disposeWhenIdle();
  assert.equal(socket.closed, false, 'dispose waits while the send is connecting');
  socket.open();
  assert.equal(socket.sent.length, 1, 'the message is sent once');
  assert.equal(socket.sent[0].method, 'chat.send');

  socket.receive('chat.delegated', { chatId: 'c1', taskId: 't1' });
  assert.equal(accepted, 1);
  assert.equal(socket.closed, true, 'the socket closes once the send is accepted');
  assert.equal(await sending, '');
  release();
  assert.equal(socket.sent.length, 1);
});

test('a dispose requested without a handed-over send closes the socket at once', async () => {
  let client = new ChatWsClient({});
  let sending = client.send('c1', 'hello', {}, null);
  let socket = FakeSocket.instances.at(-1);
  socket.open();
  client.dispose();
  assert.equal(socket.closed, true);
  await assert.rejects(sending, { reason: 'connection' });
});

test('a send whose socket closes before acceptance fails instead of resolving as sent', async () => {
  let client = new ChatWsClient({});
  let sending = client.send('c1', 'hello', {}, null);
  let socket = FakeSocket.instances.at(-1);
  socket.open();
  socket.dispatchEvent(new Event('close'));
  await assert.rejects(sending, { reason: 'connection' });
});

test('a send accepted before it is parked is not held: a later dispose does not reject it', async () => {
  let client = new ChatWsClient({});
  let sending = client.send('c1', 'hello', {}, null);
  let socket = FakeSocket.instances.at(-1);
  socket.open();
  socket.receive('chat.delegated', { chatId: 'c1', taskId: 't1' });
  client.dispose();
  assert.equal(await sending, '');
});

test('keepInUse cancels a pending disposal so a later hold release keeps the socket open', () => {
  let client = new ChatWsClient({});
  let release = client.holdForHandOver();
  client.send('c1', 'hello', {}, null).catch(() => {});
  let socket = FakeSocket.instances.at(-1);
  socket.open();
  client.disposeWhenIdle();
  client.keepInUse();
  release();
  assert.equal(socket.closed, false);
  client.dispose();
});

test('a dispose request after the last hold is released runs at that release', () => {
  let client = new ChatWsClient({});
  let release = client.holdForHandOver();
  client.send('c1', 'hello', {}, null).catch(() => {});
  let socket = FakeSocket.instances.at(-1);
  socket.open();
  client.disposeWhenIdle();
  assert.equal(socket.closed, false);
  release();
  assert.equal(socket.closed, true);
});
