import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { parseLogEntry, readLogLines } from '../../src/node/state-log.js';

function makeSG(dir) {
  return new StateGraph({
    snapshotPath: path.join(dir, 'state.json'),
    walPath: path.join(dir, 'agent-portal.wal'),
    chatsDir: path.join(dir, 'chats'),
    oldConfigPath: path.join(dir, 'no-such-old-config.json'),
  });
}

function recover(dir) {
  let sg = makeSG(dir);
  sg.load();
  return sg;
}

function setKey(sg, i) {
  sg.commit([{ op: 'set', path: `kv/k${i}`, value: `v${i}` }], 'log-recovery-test');
}

function setKeyDurable(sg, i) {
  sg.commit([{ op: 'set', path: `kv/k${i}`, value: `v${i}` }], 'log-recovery-test', { durable: true });
}

function keyValue(sg, i) {
  return sg._state.kv?.[`k${i}`];
}

function deferred() {
  let resolve;
  let promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

function failNextSyncWriteHalfway(t) {
  let realWriteSync = fs.writeSync;
  let armed = true;
  t.mock.method(fs, 'writeSync', (fd, buffer, offset = 0, length = buffer.length - offset) => {
    if (!armed) return realWriteSync(fd, buffer, offset, length);
    armed = false;
    realWriteSync(fd, buffer, offset, Math.floor(length / 2));
    let err = new Error('ENOSPC: no space left on device, write');
    err.code = 'ENOSPC';
    throw err;
  });
}

function holdWalAppendClose(t, walPath, gate, landed) {
  let realOpen = fsp.open;
  t.mock.method(fsp, 'open', async (file, flags, ...rest) => {
    let handle = await realOpen.call(fsp, file, flags, ...rest);
    if (String(file) !== walPath || flags !== 'a') return handle;
    let realWrite = handle.write;
    let realClose = handle.close;
    handle.write = async (...args) => {
      let result = await realWrite.apply(handle, args);
      landed.resolve();
      return result;
    };
    handle.close = async () => {
      await gate.promise;
      return realClose.call(handle);
    };
    return handle;
  });
}

function entryLine(v, i, extra = {}) {
  return JSON.stringify({ v, ts: v, source: 'log-recovery-test', ops: [{ op: 'set', path: `kv/k${i}`, value: `v${i}` }], ...extra });
}

describe('state log read in pieces', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-log-read-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('yields every line whatever the read size, with multi-byte text split across reads', () => {
    let file = path.join(dir, 'wal');
    let lines = ['{"v":1,"t":"Привет мир 🚀"}', '{"v":2,"t":"ąćę 字符"}', '{"v":3}'];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    for (let chunk = 1; chunk <= 9; chunk++) {
      let read = [...readLogLines(file, chunk)].map(bytes => bytes.toString('utf8'));
      assert.deepEqual(read, lines, `read size ${chunk}`);
    }
  });

  it('yields an unterminated last line as its own piece', () => {
    let file = path.join(dir, 'wal');
    fs.writeFileSync(file, '{"v":1}\n{"v":2');
    let read = [...readLogLines(file, 4)].map(bytes => bytes.toString('utf8'));
    assert.deepEqual(read, ['{"v":1}', '{"v":2']);
  });

  it('treats a null line, a non-object and an entry without ops as damaged lines', () => {
    assert.equal(parseLogEntry(Buffer.from('null')), null);
    assert.equal(parseLogEntry(Buffer.from('42')), null);
    assert.equal(parseLogEntry(Buffer.from('{"v":3}')), null);
    assert.equal(parseLogEntry(Buffer.from('{"v":"3","ops":[]}')), null);
    assert.equal(parseLogEntry(Buffer.from('{"v":3,"ops":[]}')).v, 3);
  });
});

describe('StateGraph log recovery', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-log-recovery-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('restores entries newer than the snapshot, skipping damaged lines and a null line', async () => {
    let sg = makeSG(dir);
    sg.load();
    for (let i = 0; i < 3; i++) setKey(sg, i);
    await sg._writeSnapshot();
    let walPath = path.join(dir, 'agent-portal.wal');
    fs.appendFileSync(walPath, [
      entryLine(4, 4),
      'not json at all',
      'null',
      entryLine(5, 5, { writer: 'w1', fence: 1 }),
      '',
    ].join('\n') + '\n');

    let recovered = recover(dir);
    assert.equal(recovered.version, 5);
    assert.equal(keyValue(recovered, 4), 'v4');
    assert.equal(keyValue(recovered, 5), 'v5');
    assert.equal(keyValue(recovered, 1), 'v1');
    assert.equal(recovered._ring.length, 2);
  });

  it('keeps every commit after a torn tail, including one made after the restart', async () => {
    let sg = makeSG(dir);
    sg.load();
    setKey(sg, 0);
    await sg._flushWal();
    let walPath = path.join(dir, 'agent-portal.wal');
    fs.appendFileSync(walPath, '{"v":2,"ts":2,"ops":[{"op":"set","pa');

    let afterCrash = recover(dir);
    assert.equal(afterCrash.version, 1);
    setKey(afterCrash, 7);
    await afterCrash._flushWal();

    let reloaded = recover(dir);
    assert.equal(keyValue(reloaded, 0), 'v0');
    assert.equal(keyValue(reloaded, 7), 'v7');
    assert.equal(reloaded.version, 2);
  });

  it('throws on a log that cannot be read and leaves the snapshot and the log unchanged', async () => {
    let sg = makeSG(dir);
    sg.load();
    setKey(sg, 0);
    await sg._writeSnapshot();
    let snapshotPath = path.join(dir, 'state.json');
    let walPath = path.join(dir, 'agent-portal.wal');
    fs.rmSync(walPath, { force: true });
    fs.mkdirSync(walPath);
    let snapshotBefore = fs.readFileSync(snapshotPath, 'utf8');

    assert.throws(() => makeSG(dir).load(), (err) => {
      assert.equal(err.name, 'CorruptStateError');
      assert.equal(err.code, 'corrupt-state');
      return true;
    });
    assert.equal(fs.readFileSync(snapshotPath, 'utf8'), snapshotBefore);
    assert.ok(fs.statSync(walPath).isDirectory());
  });

  it('reports a failing state serialization without a rejection and leaves the log complete', async (t) => {
    let sg = makeSG(dir);
    sg.load();
    for (let i = 0; i < 3; i++) setKey(sg, i);
    await sg._flushWal();
    let walPath = path.join(dir, 'agent-portal.wal');
    let logBefore = fs.readFileSync(walPath, 'utf8');
    let errors = [];
    t.mock.method(console, 'error', (...args) => { errors.push(args.join(' ')); });
    sg._state.poison = 10n;

    await sg._writeSnapshot();
    assert.ok(errors.some(text => text.includes('Snapshot write failed')));
    assert.equal(fs.readFileSync(walPath, 'utf8'), logBefore);

    delete sg._state.poison;
    await sg._writeSnapshot();
    assert.equal(sg._snapshotVersion, 3);
    let recovered = recover(dir);
    assert.equal(keyValue(recovered, 2), 'v2');
  });

  it('keeps commits made while the snapshot is written and while an append is in flight', async () => {
    let sg = makeSG(dir);
    sg.load();
    for (let i = 0; i < 5; i++) setKey(sg, i);
    await sg._flushWal();

    setKey(sg, 5);
    let inFlight = sg._flushWal();
    let compaction = sg._writeSnapshot();
    setKey(sg, 6);
    sg.flush();
    setKey(sg, 7);
    await Promise.all([inFlight, compaction]);
    await sg._flushWal();
    setKey(sg, 8);
    await sg._flushWal();

    let reloaded = recover(dir);
    for (let i = 0; i <= 8; i++) assert.equal(keyValue(reloaded, i), `v${i}`, `commit ${i} lost`);
    assert.equal(reloaded.version, 9);
  });

  it('loses no commit newer than the snapshot if the process stops at any file step of compaction', async (t) => {
    let sg = makeSG(dir);
    sg.load();
    for (let i = 0; i < 20; i++) setKey(sg, i);
    await sg._writeSnapshot();
    for (let i = 20; i < 30; i++) setKey(sg, i);
    await sg._flushWal();

    let snapshotTmp = path.join(dir, 'state.json.compact.tmp');
    let copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-log-crash-'));
    let copies = [];
    let copying = false;
    let captureStep = (name) => {
      if (copying) return;
      copying = true;
      try {
        let target = path.join(copyRoot, `step-${copies.length}-${name}`);
        fs.cpSync(dir, target, { recursive: true });
        copies.push(target);
      } finally {
        copying = false;
      }
    };
    let gate = deferred();
    let held = deferred();
    let realFsOpen = fsp.open;
    t.mock.method(fsp, 'open', async (file, flags, ...rest) => {
      let handle = await realFsOpen.call(fsp, file, flags, ...rest);
      if (String(file) !== snapshotTmp) return handle;
      let realWrite = handle.write;
      handle.write = async (...args) => {
        held.resolve();
        await gate.promise;
        return realWrite.apply(handle, args);
      };
      return handle;
    });
    try {
      setKey(sg, 30);
      let compaction = sg._writeSnapshot();
      await Promise.race([held.promise, compaction]);
      setKeyDurable(sg, 31);
      for (let name of ['openSync', 'writeSync', 'renameSync', 'fsyncSync', 'writeFileSync', 'truncateSync', 'ftruncateSync']) {
        let realStep = fs[name];
        t.mock.method(fs, name, (...args) => {
          captureStep(`${name}-before`);
          let result = realStep.apply(fs, args);
          captureStep(`${name}-after`);
          return result;
        });
      }
      gate.resolve();
      await compaction;
      t.mock.restoreAll();

      assert.ok(copies.length >= 4, `expected several file steps, saw ${copies.length}`);
      let snapshotWithoutNewer = 0;
      for (let copy of copies) {
        let recovered = recover(copy);
        for (let i = 0; i <= 31; i++) assert.equal(keyValue(recovered, i), `v${i}`, `${path.basename(copy)} lost commit ${i}`);
        let published = JSON.parse(fs.readFileSync(path.join(copy, 'state.json'), 'utf8'));
        if (published.kv?.k30 === 'v30' && published.kv?.k31 === undefined) snapshotWithoutNewer++;
      }
      assert.ok(snapshotWithoutNewer > 0, 'at least one copy has the published snapshot without the newer commit');
    } finally {
      gate.resolve();
      t.mock.restoreAll();
      fs.rmSync(copyRoot, { recursive: true, force: true });
    }
  });

  it('keeps every durable commit made while a large async append is in flight', async () => {
    let sg = makeSG(dir);
    sg.load();
    let big = 'x'.repeat(1_500_000);
    let durableKeys = [];
    for (let round = 0; round < 6; round++) {
      sg.commit([{ op: 'set', path: `kv/big${round}`, value: big }], 'log-recovery-test');
      let inFlight = sg._flushWal();
      for (let tick = 0; tick < round; tick++) await new Promise(resolve => setImmediate(resolve));
      let key = `durable${round}`;
      sg.commit([{ op: 'set', path: `kv/${key}`, value: 'd' }], 'log-recovery-test', { durable: true });
      durableKeys.push(key);
      await inFlight;
    }
    await sg._flushWal();

    let reloaded = recover(dir);
    for (let key of durableKeys) assert.equal(reloaded._state.kv?.[key], 'd', `${key} lost`);
    for (let round = 0; round < 6; round++) assert.equal(reloaded._state.kv?.[`big${round}`], big, `big${round} lost`);
  });

  it('writes a snapshot completely when a write returns short, sync and async', async (t) => {
    let sg = makeSG(dir);
    sg.load();
    for (let i = 0; i < 20; i++) setKey(sg, i);
    await sg._flushWal();

    let realWriteSync = fs.writeSync;
    let shortSync = true;
    t.mock.method(fs, 'writeSync', (fd, data, ...rest) => {
      if (shortSync && (typeof data === 'string' || Buffer.isBuffer(data)) && data.length > 1000) {
        shortSync = false;
        if (typeof data === 'string') return realWriteSync.call(fs, fd, data.slice(0, data.length >> 1));
        let [offset = 0, length = data.length - offset] = rest;
        return realWriteSync.call(fs, fd, data, offset, Math.ceil(length / 2));
      }
      return realWriteSync.call(fs, fd, data, ...rest);
    });
    sg.flush();
    t.mock.restoreAll();
    assert.equal(sg._snapshotVersion, 20);
    let afterSync = recover(dir);
    for (let i = 0; i < 20; i++) assert.equal(keyValue(afterSync, i), `v${i}`, `sync: commit ${i} lost`);

    for (let i = 20; i < 40; i++) setKey(sg, i);
    await sg._flushWal();
    let realOpen = fsp.open;
    let shortAsync = true;
    t.mock.method(fsp, 'open', async (file, ...rest) => {
      let handle = await realOpen.call(fsp, file, ...rest);
      if (!String(file).endsWith('.compact.tmp') || !shortAsync) return handle;
      shortAsync = false;
      let realWrite = handle.write;
      handle.write = (buffer, offset, length, position) =>
        realWrite.call(handle, buffer, offset, Math.ceil(length / 2), position);
      return handle;
    });
    await sg._writeSnapshot();
    t.mock.restoreAll();
    assert.equal(sg._snapshotVersion, 40);
    let afterAsync = recover(dir);
    for (let i = 0; i < 40; i++) assert.equal(keyValue(afterAsync, i), `v${i}`, `async: commit ${i} lost`);
  });

  it('skips a parsable line with a malformed op and restores the valid entries after it', (t) => {
    t.mock.method(console, 'error', () => {});
    fs.writeFileSync(path.join(dir, 'agent-portal.wal'), [
      entryLine(1, 1),
      JSON.stringify({ v: 2, ts: 2, source: 'log-recovery-test', ops: [null] }),
      JSON.stringify({ v: 3, ts: 3, source: 'log-recovery-test', ops: [{ op: 'set', value: 'no path' }] }),
      entryLine(4, 4),
    ].join('\n') + '\n');

    let recovered = recover(dir);
    assert.equal(recovered.version, 4);
    assert.equal(keyValue(recovered, 1), 'v1');
    assert.equal(keyValue(recovered, 4), 'v4');
  });

  it('keeps a durable commit retried after a partial write, when the async append lands first', async (t) => {
    let walPath = path.join(dir, 'agent-portal.wal');
    let sg = makeSG(dir);
    sg.load();
    setKey(sg, 0);
    let gate = deferred();
    let landed = deferred();
    holdWalAppendClose(t, walPath, gate, landed);
    let inFlight = sg._flushWal();
    await landed.promise;
    failNextSyncWriteHalfway(t);
    assert.throws(() => setKeyDurable(sg, 1), /Durable WAL write failed/);
    gate.resolve();
    await inFlight;
    setKeyDurable(sg, 2);

    let reloaded = recover(dir);
    for (let i = 0; i <= 2; i++) assert.equal(keyValue(reloaded, i), `v${i}`, `commit ${i} lost`);
  });

  it('keeps a durable commit retried after a partial write, when the partial write lands first', async (t) => {
    let sg = makeSG(dir);
    sg.load();
    setKey(sg, 0);
    let inFlight = sg._flushWal();
    failNextSyncWriteHalfway(t);
    assert.throws(() => setKeyDurable(sg, 1), /Durable WAL write failed/);
    await inFlight;
    setKeyDurable(sg, 2);

    let reloaded = recover(dir);
    for (let i = 0; i <= 2; i++) assert.equal(keyValue(reloaded, i), `v${i}`, `commit ${i} lost`);
  });

  it('fsyncs the log directory right after replacing the log, before the snapshot step that follows', async (t) => {
    let sg = makeSG(dir);
    sg.load();
    for (let i = 0; i < 5; i++) setKey(sg, i);
    await sg._writeSnapshot();
    let walPath = path.join(dir, 'agent-portal.wal');
    let fdPaths = new Map();
    let steps = [];
    let realOpen = fs.openSync;
    let realFsync = fs.fsyncSync;
    let realRename = fs.renameSync;
    t.mock.method(fs, 'openSync', (file, ...rest) => {
      let fd = realOpen(file, ...rest);
      fdPaths.set(fd, String(file));
      return fd;
    });
    t.mock.method(fs, 'fsyncSync', (fd) => {
      steps.push({ op: 'fsync', target: fdPaths.get(fd) });
      return realFsync(fd);
    });
    t.mock.method(fs, 'renameSync', (from, to) => {
      steps.push({ op: 'rename', target: String(to) });
      return realRename(from, to);
    });
    try {
      setKey(sg, 5);
      await sg._flushWal();
      await sg._writeSnapshot();
    } finally {
      t.mock.restoreAll();
    }
    let logRename = steps.findIndex(step => step.op === 'rename' && step.target === walPath);
    assert.notEqual(logRename, -1, 'the log is replaced by a rename');
    assert.deepEqual(steps[logRename + 1], { op: 'fsync', target: dir }, 'the log directory is fsynced right after the rename');
    let recovered = recover(dir);
    for (let i = 0; i <= 5; i++) assert.equal(keyValue(recovered, i), `v${i}`, `commit ${i} lost`);
  });
});
