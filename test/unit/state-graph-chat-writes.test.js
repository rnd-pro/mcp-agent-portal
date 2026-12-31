import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { StateGraph } from '../../src/node/state-graph.js';

const STATE_GRAPH_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/node/state-graph.js')).href;
const CHAT_ID = 'chat-large';

function seedChat(chatsDir, id, text) {
  fs.mkdirSync(chatsDir, { recursive: true });
  let chat = { id, title: 'test chat', messages: [{ role: 'user', content: text, ts: 1 }], createdAt: 1, updatedAt: 1 };
  fs.writeFileSync(path.join(chatsDir, `${id}.json`), JSON.stringify(chat, null, 2));
}

function storedMessages(chatsDir, id) {
  return JSON.parse(fs.readFileSync(path.join(chatsDir, `${id}.json`), 'utf8')).messages.map(message => message.content);
}

function isChatTmp(file, id) {
  return path.basename(String(file)).startsWith(`.${id}.`);
}

function isChatFile(file, id) {
  return String(file).endsWith(path.sep + id + '.json');
}

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

async function waitFor(predicate, timeoutMs = 5000) {
  let started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not reached in time');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('state-graph chat file writes', () => {
  let dir;
  let chatsDir;
  let sg;
  let originalOpen;
  let originalRename;
  let originalRenameSync;
  let originalWarn;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-chat-writes-'));
    chatsDir = path.join(dir, 'chats');
    seedChat(chatsDir, CHAT_ID, 'before');
    originalOpen = fsp.open;
    originalRename = fsp.rename;
    originalRenameSync = fs.renameSync;
    originalWarn = console.warn;
    console.warn = () => {};
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir,
      oldConfigPath: path.join(dir, 'no-such-old-config.json'),
    });
    sg.load();
  });

  afterEach(async () => {
    fsp.open = originalOpen;
    fsp.rename = originalRename;
    fs.renameSync = originalRenameSync;
    console.warn = originalWarn;
    try { await sg.flushChatWrites(); } catch { /* none */ }
    sg.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function countReplacements() {
    let count = { value: 0 };
    let note = to => { if (isChatFile(to, CHAT_ID)) count.value += 1; };
    fsp.rename = async (from, to) => { note(to); return originalRename(from, to); };
    fs.renameSync = (from, to) => { note(to); return originalRenameSync(from, to); };
    return count;
  }

  function holdChatWrites() {
    let gate = {};
    gate.promise = new Promise(resolve => { gate.release = resolve; });
    fsp.open = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID)) await gate.promise;
      return originalOpen(file, ...rest);
    };
    return gate;
  }

  // Each temporary write of the chat waits for its own release, in the order the writes start.
  function holdEachChatWrite() {
    let held = [];
    fsp.open = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID)) await new Promise(resolve => held.push(resolve));
      return originalOpen(file, ...rest);
    };
    return held;
  }

  it('seven quick messages cause at most two replacements and store the last message', async () => {
    let replaced = countReplacements();
    let gate = holdChatWrites();
    for (let i = 0; i < 7; i += 1) sg.appendChatMessage(CHAT_ID, { role: 'user', content: `message ${i}` });
    await tick();
    await tick();
    gate.release();
    await sg.flushChatWrites();

    assert.ok(replaced.value <= 2, `expected at most 2 replacements, got ${replaced.value}`);
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'message 6');
    assert.equal(sg.chatWritesPending(), 0);
  });

  it('seven messages spread over event-loop turns still leave at most two replacements', async () => {
    let replaced = countReplacements();
    let gate = holdChatWrites();
    for (let i = 0; i < 7; i += 1) {
      sg.appendChatMessage(CHAT_ID, { role: 'user', content: `turn ${i}` });
      await tick();
    }
    gate.release();
    await sg.flushChatWrites();

    assert.ok(replaced.value <= 2, `expected at most 2 replacements, got ${replaced.value}`);
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'turn 6');
  });

  it('a failed write keeps the last message pending and a retry stores it without another message', async () => {
    let failures = 1;
    fsp.open = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID) && failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('simulated write failure'), { code: 'ENOSPC' });
      }
      return originalOpen(file, ...rest);
    };
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'last after failure' });
    await sg.flushChatWrites();

    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'before');
    assert.equal(sg.chatWritesPending(), 1);
    await waitFor(() => storedMessages(chatsDir, CHAT_ID).at(-1) === 'last after failure');
    assert.equal(sg.chatWritesPending(), 0);
    assert.deepEqual(fs.readdirSync(chatsDir).filter(name => name.endsWith('.tmp')), []);
  });

  it('a failed write is stored by flush() at exit when no retry has run yet', async () => {
    let failures = 1;
    fsp.open = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID) && failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('simulated write failure'), { code: 'EIO' });
      }
      return originalOpen(file, ...rest);
    };
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'last before exit' });
    await sg.flushChatWrites();
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'before');

    sg.flush();
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'last before exit');
  });

  it('a flush during an in-flight write leaves the newest state and no older overwrite', async () => {
    let gate = holdChatWrites();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'older in flight' });
    await tick();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'newest' });
    sg.flush();
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'newest');

    gate.release();
    await sg.flushChatWrites();
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'newest');
    assert.deepEqual(fs.readdirSync(chatsDir).filter(name => name.endsWith('.tmp')), []);
  });

  it('a delete during an in-flight write does not recreate the chat file', async () => {
    let gate = holdChatWrites();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'written after delete' });
    await tick();
    sg.deleteChat(CHAT_ID);
    gate.release();
    await sg.flushChatWrites();

    assert.equal(fs.existsSync(path.join(chatsDir, `${CHAT_ID}.json`)), false);
  });

  it('a waiting chat write does not bring back a chat deleted before it started', async () => {
    let gate = holdChatWrites();
    seedChat(chatsDir, 'chat-other', 'other');
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'first' });
    sg.appendChatMessage('chat-other', { role: 'user', content: 'other message' });
    sg.deleteChat('chat-other');
    gate.release();
    await sg.flushChatWrites();

    assert.equal(fs.existsSync(path.join(chatsDir, 'chat-other.json')), false);
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'first');
  });

  it('a finished write lands while a newer message waits, and the newest state is stored after it', async () => {
    let held = holdEachChatWrite();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'first' });
    await waitFor(() => held.length === 1);
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'newest' });
    held[0]();
    await waitFor(() => storedMessages(chatsDir, CHAT_ID).at(-1) === 'first');
    assert.equal(sg.chatWritesPending(), 1);

    await waitFor(() => held.length === 2);
    held[1]();
    await sg.flushChatWrites();
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'newest');
    assert.equal(sg.chatWritesPending(), 0);
  });

  it('an in-flight write does not overwrite a state stored by a flush that happened during it', async () => {
    let held = holdEachChatWrite();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'in flight' });
    await waitFor(() => held.length === 1);
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'flushed' });
    sg.flush();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'newest' });

    held[0]();
    await waitFor(() => held.length === 2);
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'flushed');
    held[1]();
    await sg.flushChatWrites();
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'newest');
    assert.deepEqual(fs.readdirSync(chatsDir).filter(name => name.endsWith('.tmp')), []);
  });

  it('an in-flight write does not bring back the content of a chat deleted and re-created during it', async () => {
    let held = holdEachChatWrite();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'old content' });
    await waitFor(() => held.length === 1);
    sg.deleteChat(CHAT_ID);
    sg._queueChatWrite(CHAT_ID, {
      id: CHAT_ID,
      title: 'recreated',
      messages: [{ role: 'user', content: 'recreated content', ts: 2 }],
      createdAt: 2,
      updatedAt: 2,
    });
    held[0]();
    await waitFor(() => held.length === 2);
    held[1]();
    await sg.flushChatWrites();

    assert.deepEqual(storedMessages(chatsDir, CHAT_ID), ['recreated content']);
  });

  function recreatedChat() {
    return {
      id: CHAT_ID,
      title: 'recreated',
      messages: [{ role: 'user', content: 'recreated content', ts: 2 }],
      createdAt: 2,
      updatedAt: 2,
    };
  }

  it('a chat re-created while its write waits keeps the re-created file after the queued removal', async () => {
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'waiting before delete' });
    sg.deleteChat(CHAT_ID);
    sg._queueChatWrite(CHAT_ID, recreatedChat());
    await sg.flushChatWrites();

    assert.deepEqual(storedMessages(chatsDir, CHAT_ID), ['recreated content']);
    assert.equal(sg.chatWritesPending(), 0);
  });

  it('a chat re-created before flush() keeps the re-created file after the queued removal', async () => {
    sg.deleteChat(CHAT_ID);
    sg._queueChatWrite(CHAT_ID, recreatedChat());
    sg.flush();
    assert.deepEqual(storedMessages(chatsDir, CHAT_ID), ['recreated content']);

    await sg.flushChatWrites();
    assert.deepEqual(storedMessages(chatsDir, CHAT_ID), ['recreated content']);
    assert.equal(sg.chatWritesPending(), 0);
  });
});

describe('state-graph exit flush', () => {
  let dir;
  let chatsDir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-chat-exit-'));
    chatsDir = path.join(dir, 'chats');
    seedChat(chatsDir, CHAT_ID, 'before');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // The child mirrors server/backend.js: its own exit cleanup and a SIGTERM handler that calls process.exit()
  // before the state graph is created. The chat write is held in flight, so only the exit flush can store it.
  function runChild(mode) {
    let script = `
      import fsp from 'node:fs/promises';
      import { getStateGraph } from ${JSON.stringify(STATE_GRAPH_URL)};
      let chatTmp = ${JSON.stringify('/.' + CHAT_ID + '.')};
      let hangOpen = fsp.open;
      fsp.open = (file, ...rest) => String(file).includes(chatTmp) ? new Promise(() => {}) : hangOpen(file, ...rest);
      process.on('exit', () => {});
      process.on('SIGTERM', () => { process.exit(); });
      let sg = getStateGraph();
      sg.load();
      sg.appendChatMessage(${JSON.stringify(CHAT_ID)}, { role: 'user', content: 'last before shutdown' });
      if (${JSON.stringify(mode)} === 'term') {
        process.kill(process.pid, 'SIGTERM');
        setInterval(() => {}, 1000);
      } else {
        process.exit(0);
      }
    `;
    let scriptFile = path.join(dir, `child-${mode}.mjs`);
    fs.writeFileSync(scriptFile, script);
    let env = {
      ...process.env,
      PORTAL_STATE_PATH: path.join(dir, 'state.json'),
      PORTAL_WAL_PATH: path.join(dir, 'state.wal'),
      PORTAL_CONFIG_PATH: path.join(dir, 'no-such-config.json'),
      PORTAL_CHATS_DIR: chatsDir,
      PORTAL_BACKEND: '',
    };
    return new Promise((resolve, reject) => {
      let proc = spawn(process.execPath, [scriptFile], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      proc.stderr.on('data', chunk => { err += chunk; });
      proc.on('error', reject);
      proc.on('exit', () => resolve(err));
    });
  }

  it('stores the last message on SIGTERM with a write still waiting', async () => {
    await runChild('term');
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'last before shutdown');
  });

  it('stores the last message on a normal process exit with a write still waiting', async () => {
    await runChild('exit');
    assert.equal(storedMessages(chatsDir, CHAT_ID).at(-1), 'last before shutdown');
  });
});

describe('state-graph read and input values never change the stored chat', () => {
  let dir;
  let chatsDir;
  let sg;
  let originalWarn;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-chat-alias-'));
    chatsDir = path.join(dir, 'chats');
    seedChat(chatsDir, CHAT_ID, 'before');
    originalWarn = console.warn;
    console.warn = () => {};
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir,
      oldConfigPath: path.join(dir, 'no-such-old-config.json'),
    });
    sg.load();
  });

  afterEach(async () => {
    console.warn = originalWarn;
    try { await sg.flushChatWrites(); } catch { /* none */ }
    sg.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function storedChat() {
    await sg.flushChatWrites();
    return JSON.parse(fs.readFileSync(path.join(chatsDir, `${CHAT_ID}.json`), 'utf8'));
  }

  function eventInput(summary) {
    return {
      key: 'obs-1',
      class: 'observed',
      kind: 'post',
      type: 'note',
      summary,
      details: { note: 'kept' },
      links: { chatId: 'chat-a' },
    };
  }

  it('changing a chat from getChat leaves the cache and the file unchanged', async () => {
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'second', meta: { tags: ['a'] } });
    let read = sg.getChat(CHAT_ID);
    read.messages[0].content = 'changed by reader';
    read.messages[1].meta.tags.push('reader');
    read.name = 'changed by reader';
    let again = sg.getChat(CHAT_ID);
    assert.equal(again.messages[0].content, 'before');
    assert.deepEqual(again.messages[1].meta.tags, ['a']);
    assert.notEqual(again.name, 'changed by reader');
    let stored = await storedChat();
    assert.equal(stored.messages[0].content, 'before');
    assert.deepEqual(stored.messages[1].meta.tags, ['a']);
  });

  it('changing the message object after appendChatMessage leaves the stored chat unchanged', async () => {
    let msg = { role: 'user', content: 'sent', meta: { tags: ['a'] } };
    sg.appendChatMessage(CHAT_ID, msg);
    msg.content = 'changed after append';
    msg.meta.tags.push('late');
    let stored = await storedChat();
    assert.equal(stored.messages[1].content, 'sent');
    assert.deepEqual(stored.messages[1].meta.tags, ['a']);
    assert.equal(sg.getChat(CHAT_ID).messages[1].content, 'sent');
  });

  it('changing the replacement array after replaceChatMessages leaves the stored chat unchanged', async () => {
    let messages = [{ role: 'user', content: 'replaced', nested: { n: 1 } }];
    sg.replaceChatMessages(CHAT_ID, messages);
    messages[0].content = 'changed after replace';
    messages[0].nested.n = 2;
    messages.push({ role: 'user', content: 'extra' });
    let stored = await storedChat();
    assert.deepEqual(stored.messages, [{ role: 'user', content: 'replaced', nested: { n: 1 } }]);
  });

  it('an event returned by appendChatEvent and the input event are not shared with the stored chat', async () => {
    let input = eventInput('first');
    let returned = sg.appendChatEvent(CHAT_ID, input);
    assert.ok(returned);
    returned.summary = 'changed returned';
    returned.details.note = 'changed returned';
    input.details.note = 'changed input';
    input.links.chatId = 'changed input';
    let stored = await storedChat();
    let event = stored.messages.find(message => message.role === 'event');
    assert.equal(event.summary, 'first');
    assert.equal(event.details.note, 'kept');
    assert.equal(event.links.chatId, 'chat-a');
  });

  it('a chat read earlier does not change when a later message is written', async () => {
    let earlier = sg.getChat(CHAT_ID);
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'later' });
    sg.appendChatEvent(CHAT_ID, eventInput('later event'));
    assert.equal(earlier.messages.length, 1);
    assert.equal(earlier.messages[0].content, 'before');
    let current = sg.getChat(CHAT_ID);
    assert.equal(current.messages.length, 3);
  });

  it('a transaction returned by appendChatProjectTransactions is not shared with the stored chat', async () => {
    let transaction = { id: 'tx-1', targetProject: 'p', payload: { items: ['a'] } };
    let returned = sg.appendChatProjectTransactions(CHAT_ID, [transaction]);
    assert.equal(returned.length, 1);
    returned[0].payload.items.push('changed returned');
    transaction.payload.items.push('changed input');
    let stored = await storedChat();
    assert.deepEqual(stored.projectTransactions, [{ id: 'tx-1', targetProject: 'p', payload: { items: ['a'] } }]);
  });
});

describe('state-graph block writes of chat files', () => {
  let dir;
  let chatsDir;
  let sg;
  let originalOpen;
  let originalWarn;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-chat-blocks-'));
    chatsDir = path.join(dir, 'chats');
    seedChat(chatsDir, CHAT_ID, 'before');
    originalOpen = fsp.open;
    originalWarn = console.warn;
    console.warn = () => {};
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir,
      oldConfigPath: path.join(dir, 'no-such-old-config.json'),
    });
    sg.load();
  });

  afterEach(async () => {
    fsp.open = originalOpen;
    console.warn = originalWarn;
    try { await sg.flushChatWrites(); } catch { /* none */ }
    sg.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function chatFileBytes() {
    return fs.readFileSync(path.join(chatsDir, `${CHAT_ID}.json`), 'utf8');
  }

  function gateChatOpen() {
    let gate = {};
    gate.promise = new Promise(resolve => { gate.release = resolve; });
    fsp.open = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID)) await gate.promise;
      return originalOpen(file, ...rest);
    };
    return gate;
  }

  it('chat file bytes equal JSON.stringify of the chat for non-ASCII, lone surrogates, nested and empty values over several blocks', async () => {
    let content = 'Привет 🙂 é'.repeat(120000) + '\uD800';
    sg.appendChatMessage(CHAT_ID, {
      role: 'user',
      content,
      ts: 2,
      meta: { empty: {}, list: [], nested: { deep: [{ x: null, y: true, z: 1.5 }] }, gone: undefined },
    });
    await sg.flushChatWrites();
    let expected = JSON.stringify(sg.getChat(CHAT_ID), null, 2);
    assert.ok(Buffer.byteLength(expected) > 2 * 1024 * 1024, 'the chat spans several blocks');
    assert.equal(chatFileBytes(), expected);
  });

  it('the exit flush writes the same bytes for a chat of several blocks', () => {
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'é'.repeat(900000), ts: 3, list: [] });
    sg.flush();
    assert.equal(chatFileBytes(), JSON.stringify(sg.getChat(CHAT_ID), null, 2));
  });

  it('a message added during a multi-block write is kept: the stored file ends with the newest state', async () => {
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'big '.repeat(400000), ts: 4 });
    let gate = gateChatOpen();
    await tick();
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: 'second', ts: 5 });
    gate.release();
    await sg.flushChatWrites();
    let stored = JSON.parse(chatFileBytes()).messages.map(message => message.content);
    assert.equal(stored.length, 3);
    assert.equal(stored[2], 'second');
    assert.equal(chatFileBytes(), JSON.stringify(sg.getChat(CHAT_ID), null, 2));
  });

  it('a write that fails after some blocks keeps the old file, leaves no temporary file, and the retry stores the last message', async () => {
    let failing = true;
    fsp.open = async (file, ...rest) => {
      let handle = await originalOpen(file, ...rest);
      if (!isChatTmp(file, CHAT_ID)) return handle;
      let writes = 0;
      return new Proxy(handle, {
        get(target, prop) {
          if (prop === 'write') {
            return (...args) => {
              writes += 1;
              if (failing && writes > 1) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
              return target.write(...args);
            };
          }
          let value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    let large = 'x'.repeat(3 * 1024 * 1024);
    sg.appendChatMessage(CHAT_ID, { role: 'user', content: large, ts: 6 });
    await sg.flushChatWrites();
    assert.equal(JSON.parse(chatFileBytes()).messages.length, 1, 'the old file is intact');
    assert.equal(fs.readdirSync(chatsDir).filter(name => name.startsWith(`.${CHAT_ID}.`)).length, 0);
    failing = false;
    await waitFor(() => JSON.parse(chatFileBytes()).messages.length === 2);
    assert.equal(JSON.parse(chatFileBytes()).messages.at(-1).content, large);
  });
});
