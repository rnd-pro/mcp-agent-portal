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
  let originalWriteFile;
  let originalRename;
  let originalRenameSync;
  let originalWarn;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-chat-writes-'));
    chatsDir = path.join(dir, 'chats');
    seedChat(chatsDir, CHAT_ID, 'before');
    originalWriteFile = fsp.writeFile;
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
    fsp.writeFile = originalWriteFile;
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
    fsp.writeFile = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID)) await gate.promise;
      return originalWriteFile(file, ...rest);
    };
    return gate;
  }

  // Each temporary write of the chat waits for its own release, in the order the writes start.
  function holdEachChatWrite() {
    let held = [];
    fsp.writeFile = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID)) await new Promise(resolve => held.push(resolve));
      return originalWriteFile(file, ...rest);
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
    fsp.writeFile = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID) && failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('simulated write failure'), { code: 'ENOSPC' });
      }
      return originalWriteFile(file, ...rest);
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
    fsp.writeFile = async (file, ...rest) => {
      if (isChatTmp(file, CHAT_ID) && failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('simulated write failure'), { code: 'EIO' });
      }
      return originalWriteFile(file, ...rest);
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
      fsp.writeFile = () => new Promise(() => {});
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
