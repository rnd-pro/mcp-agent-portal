/**
 * Integration test: installed servers and chat settings over the HTTP API of a real web server on an isolated home.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { startIsolatedWebServer } from './support/web-server.js';

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let portal;

before(async () => {
  portal = await startIsolatedWebServer({
    'fixture-server': {
      command: 'fixture-command',
      args: ['--stdio'],
    },
  });
});

after(() => portal?.stop());

/**
 * @param {string} route
 * @param {object | string} [body] a string is sent as it is
 */
async function request(route, body) {
  let response = await fetch(`${portal.base}${route}`, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return {
    status: response.status,
    data: await response.json(),
  };
}

describe('installed servers over HTTP', () => {
  it('GET /api/marketplace returns the installed servers and the registry', async () => {
    let { status, data } = await request('/api/marketplace');
    assert.equal(status, 200);
    assert.equal(data.installed['fixture-server']?.command, 'fixture-command');
    assert.ok(data.available.length > 0, 'the registry has entries');
    assert.ok(data.available.every(entry => entry.name), 'every registry entry has a name');
  });

  it('GET /api/instances lists a configured server that has not started', async () => {
    let { status, data } = await request('/api/instances');
    assert.equal(status, 200);
    let instance = data.find(entry => entry.name === 'fixture-server');
    assert.equal(instance?.command, 'fixture-command');
    assert.deepEqual(instance.args, ['--stdio']);
    assert.equal(instance.pid, null);
  });
});

describe('chat settings over HTTP', () => {
  let chatId;
  let update = updates => request('/api/chats/update', { id: chatId, ...updates });
  let stored = async () => (await request('/api/chats/get', { id: chatId })).data;

  before(async () => {
    let { status, data } = await request('/api/chats', { adapter: 'pool', name: 'Settings' });
    assert.equal(status, 200);
    chatId = data.id;
    assert.ok(chatId);
  });

  it('stores the provider and the model, and clears the model when the provider changes', async () => {
    assert.equal((await update({ provider: 'opencode', model: 'opencode/example' })).status, 200);
    let chat = await stored();
    assert.equal(chat.provider, 'opencode');
    assert.equal(chat.model, 'opencode/example');

    assert.equal((await update({ provider: 'antigravity', model: null })).status, 200);
    chat = await stored();
    assert.equal(chat.provider, 'antigravity');
    assert.equal(chat.model, null);
  });

  it('keeps the stored value when an unfilled template arrives', async () => {
    await update({ model: 'example-model' });
    await update({ model: '{{val}}', name: 'Renamed' });
    let chat = await stored();
    assert.equal(chat.model, 'example-model');
    assert.equal(chat.name, 'Renamed', 'the other fields of the same update are stored');
  });

  it('stores no unknown field', async () => {
    let before = Object.keys(await stored()).sort();
    let { status } = await request('/api/chats/update',
      `{"id":"${chatId}","name":"Known","{{id}}":"value","unknownField":"value","__proto__":{"admin":true}}`);
    assert.equal(status, 200);
    let chat = await stored();
    assert.equal(chat.name, 'Known');
    assert.deepEqual(Object.keys(chat).sort(), before);
  });

  it('answers 404 for a deleted chat', async () => {
    assert.equal((await request('/api/chats/delete', { id: chatId })).status, 200);
    assert.equal((await request('/api/chats/get', { id: chatId })).status, 404);
  });
});
