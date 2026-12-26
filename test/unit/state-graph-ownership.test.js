import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StateGraph } from '../../src/node/state-graph.js';

// Single-writer ownership guard: two long-lived backends pointed at one snapshot must not both
// rewrite/compact it (the multi-backend race that clobbered persistent state). The newest claimant
// owns the snapshot; a superseded instance refuses to write and emits 'ownership-lost'. Identity is a
// per-instance token; the recorded pid is only a liveness signal for a DIFFERENT owner. Tests inject a
// distinct `instancePid` + `isPidAlive` so two simulated processes live inside this one test process.
describe('state-graph single-writer ownership guard', () => {
  let dir;
  let instances;
  let alive;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ownership-'));
    instances = [];
    alive = new Set();
  });

  afterEach(() => {
    for (let sg of instances) { try { clearInterval(sg._ownerHeartbeat); } catch { /* none */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeSG(token, { pid, guard = true } = {}) {
    if (pid) alive.add(pid);
    let sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
      oldConfigPath: path.join(dir, 'no-such-old-config.json'),
      ownershipGuard: guard,
      instanceToken: token,
      instancePid: pid,
      isPidAlive: (p) => alive.has(p),
    });
    instances.push(sg);
    return sg;
  }

  let readSnapshot = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  let ownerPath = () => path.join(dir, 'state.json.owner');

  it('a superseded instance refuses to write the snapshot and emits ownership-lost; the owner writes', () => {
    let a = makeSG('A', { pid: 1001 });
    a.load();
    a.commit([{ op: 'set', path: 'ui/x', value: 1 }], 'test');
    a._writeSnapshotSync();
    assert.equal(readSnapshot().ui.x, 1, 'owner A persisted its commit');

    let b = makeSG('B', { pid: 1002 });
    b.load(); // B (a distinct live pid) claims ownership → A is superseded

    let aLost = false;
    a.on('ownership-lost', () => { aLost = true; });
    a.commit([{ op: 'set', path: 'ui/x', value: 999 }], 'test');
    a._writeSnapshotSync();

    assert.equal(aLost, true, 'the superseded instance emitted ownership-lost');
    assert.equal(a._ownershipLost, true, 'and set its in-memory short-circuit flag');
    assert.equal(readSnapshot().ui.x, 1, 'A did NOT clobber the snapshot with its stale 999');

    b.commit([{ op: 'set', path: 'ui/y', value: 2 }], 'test');
    b._writeSnapshotSync();
    assert.equal(readSnapshot().ui.y, 2, 'owner B persists normally');
    assert.equal(readSnapshot().ui.x, 1, 'B kept the loaded value, no corruption');
  });

  it('FAIL-OPEN: a foreign-token record bearing OUR OWN pid (a failed re-claim) is reclaimed, never blocks', () => {
    // This is the inverse data-loss the guard must avoid: the sole backend silently stops persisting.
    let a = makeSG('A', { pid: 1001 });
    a.load();
    // Simulate a stale self-record: our pid, a foreign token (e.g. an earlier claim that lost its token).
    fs.writeFileSync(ownerPath(), JSON.stringify({ pid: 1001, token: 'STALE-SELF', startedAt: 1 }));
    assert.equal(a._ownsSnapshot(), true, 'our own pid with a foreign token is reclaimed, not blocked');
    a.commit([{ op: 'set', path: 'ui/v', value: 42 }], 'test');
    a._writeSnapshotSync();
    assert.equal(readSnapshot().ui.v, 42, 'the sole backend keeps persisting');
  });

  it('reclaims after the previous owner record goes dead (stale, non-alive pid)', () => {
    let a = makeSG('A', { pid: 1001 });
    a.load();
    fs.writeFileSync(ownerPath(), JSON.stringify({ pid: 9999, token: 'GHOST', startedAt: 1 })); // 9999 not in `alive`
    assert.equal(a._ownsSnapshot(), true, 'a dead owner record is reclaimed (fail-open)');
    a.commit([{ op: 'set', path: 'ui/z', value: 7 }], 'test');
    a._writeSnapshotSync();
    assert.equal(readSnapshot().ui.z, 7);
  });

  it('a superseded instance drops WAL writes (no version-colliding appends to the shared WAL)', () => {
    let a = makeSG('A', { pid: 1001 });
    a.load();
    let b = makeSG('B', { pid: 1002 });
    b.load(); // supersede A
    a._writeSnapshotSync(); // A detects loss → sets _ownershipLost
    assert.equal(a._ownershipLost, true);

    let walBefore = fs.existsSync(path.join(dir, 'state.wal')) ? fs.readFileSync(path.join(dir, 'state.wal'), 'utf8') : '';
    a.commit([{ op: 'set', path: 'ui/ghost', value: 'should-not-persist' }], 'test', { durable: true });
    let walAfter = fs.existsSync(path.join(dir, 'state.wal')) ? fs.readFileSync(path.join(dir, 'state.wal'), 'utf8') : '';
    assert.equal(walAfter, walBefore, 'the superseded instance appended nothing to the shared WAL');
    assert.ok(!walAfter.includes('should-not-persist'), 'its abandoned commit is not on disk');
  });

  it('re-reads ownership from disk before a WAL append, even when the heartbeat has not fired yet', async () => {
    // Closes the heartbeat-sized window: A loses ownership on disk but its cached flag is still clear.
    // The fresh _ownsSnapshot() re-check inside _flushWal must catch it before the async append lands.
    let a = makeSG('A', { pid: 1001 });
    a.load();
    a.commit([{ op: 'set', path: 'ui/a', value: 1 }], 'test');
    await a._flushWal();
    let walAfterOwner = fs.readFileSync(path.join(dir, 'state.wal'), 'utf8');

    // A different live writer takes the owner record on disk; A's cached flag is intentionally NOT set.
    alive.add(1002);
    fs.writeFileSync(ownerPath(), JSON.stringify({ pid: 1002, token: 'B', startedAt: Date.now() }));
    assert.equal(a._ownershipLost, false, 'cached flag still clear (heartbeat has not run)');

    a.commit([{ op: 'set', path: 'ui/a', value: 999 }], 'test');
    await a._flushWal();

    assert.equal(a._ownershipLost, true, 'the fresh on-disk re-check detected the takeover');
    assert.equal(
      fs.readFileSync(path.join(dir, 'state.wal'), 'utf8'),
      walAfterOwner,
      'A appended nothing after losing ownership on disk',
    );
  });

  it('async _writeSnapshot re-checks ownership before publishing, not just at entry — a takeover mid-write does not clobber the new owner', async () => {
    // Closes the async-write-window: _writeSnapshot() is several real fs `await`s deep (WAL flush,
    // snapshot write+fsync, rename, dir fsync) between its entry ownership check and the point it
    // actually mutates shared durable state. Start A's async write, then — entirely SYNCHRONOUSLY,
    // before A's write resumes past its first await — have B take over and publish its own snapshot.
    // A's write must detect the takeover before it publishes/truncates, not clobber B's durable state.
    let a = makeSG('A', { pid: 1001 });
    a.load();
    a.commit([{ op: 'set', path: 'ui/x', value: 1 }], 'test');
    a._writeSnapshotSync();
    assert.equal(readSnapshot().ui.x, 1, 'A persisted its first commit');

    a.commit([{ op: 'set', path: 'ui/x', value: 'A-stale' }], 'test');
    let aWrite = a._writeSnapshot(); // starts async; suspends at its first await, returning control here

    let b = makeSG('B', { pid: 1002 });
    b.load(); // synchronous: claims ownership on disk before A's async write resumes
    b.commit([{ op: 'set', path: 'ui/x', value: 'B-owns-it' }], 'test');
    b._writeSnapshotSync(); // synchronous: fully publishes B's snapshot + WAL before A's write proceeds

    let aLost = false;
    a.on('ownership-lost', () => { aLost = true; });
    await aWrite;

    assert.equal(aLost, true, 'A detected the takeover before publishing and emitted ownership-lost');
    assert.equal(readSnapshot().ui.x, 'B-owns-it', 'A did not clobber B\'s snapshot with its stale write');
    assert.ok(!fs.existsSync(path.join(dir, 'state.json.tmp')), 'A cleaned up its abandoned tmp snapshot');
  });

  it('stamps every WAL record with the writer token and a per-writer monotonic fence', async () => {
    let a = makeSG('A', { pid: 1001 });
    a.load();
    a.commit([{ op: 'set', path: 'ui/a', value: 1 }], 'test');
    a.commit([{ op: 'set', path: 'ui/b', value: 2 }], 'test');
    await a._flushWal();

    let entries = fs.readFileSync(path.join(dir, 'state.wal'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(entries.length >= 2);
    for (let entry of entries) {
      assert.equal(entry.writer, 'A', 'record carries the writer token');
      assert.equal(typeof entry.fence, 'number', 'record carries a numeric fence');
    }
    let fences = entries.map((e) => e.fence);
    for (let i = 1; i < fences.length; i++) {
      assert.ok(fences[i] > fences[i - 1], 'the per-writer fence is strictly monotonic');
    }
  });

  it('a takeover right after the snapshot rename keeps the log file and the new owner\'s commit', async (t) => {
    let walPath = path.join(dir, 'state.wal');
    let snapshotPath = path.join(dir, 'state.json');
    let a = makeSG('A', { pid: 1001 });
    a.load();
    a.commit([{ op: 'set', path: 'ui/a', value: 1 }], 'test');
    await a._flushWal();
    a.commit([{ op: 'set', path: 'ui/a', value: 2 }], 'test');
    let inode = fs.statSync(walPath).ino;
    let b = makeSG('B', { pid: 1002 });
    let bFd = null;
    let aLost = false;
    a.on('ownership-lost', () => { aLost = true; });
    let realRename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      realRename(from, to);
      if (bFd !== null || String(to) !== snapshotPath) return;
      b.load();
      bFd = fs.openSync(walPath, 'a');
    });
    await a._writeSnapshot();
    t.mock.restoreAll();

    assert.equal(aLost, true, 'A detected the takeover before replacing the log');
    assert.equal(fs.statSync(walPath).ino, inode, 'the log is still the same file');
    fs.writeSync(bFd, JSON.stringify({ v: b.version + 1, ts: 3, source: 'takeover', ops: [{ op: 'set', path: 'ui/b', value: 'B' }], writer: 'B', fence: 1 }) + '\n');
    fs.fsyncSync(bFd);
    fs.closeSync(bFd);
    let reloaded = makeSG('C', { pid: 1003 });
    reloaded.load();
    assert.equal(reloaded._state.ui?.b, 'B', 'the new owner\'s commit is in the reloaded state');
  });

  it('a takeover while the log is rewritten leaves the log unchanged and keeps the new owner\'s commit', async (t) => {
    let walPath = path.join(dir, 'state.wal');
    let tmpLog = walPath + '.compact.tmp';
    let a = makeSG('A', { pid: 1001 });
    a.load();
    for (let i = 0; i < 3; i++) a.commit([{ op: 'set', path: `ui/k${i}`, value: i }], 'test');
    await a._flushWal();
    a.commit([{ op: 'set', path: 'ui/late', value: 'A' }], 'test');
    let inode = fs.statSync(walPath).ino;
    let b = makeSG('B', { pid: 1002 });
    let fdPaths = new Map();
    let injected = false;
    let bFd = null;
    let aLost = false;
    a.on('ownership-lost', () => { aLost = true; });
    let realOpen = fs.openSync;
    let realFsync = fs.fsyncSync;
    t.mock.method(fs, 'openSync', (file, ...rest) => {
      let fd = realOpen(file, ...rest);
      fdPaths.set(fd, String(file));
      return fd;
    });
    t.mock.method(fs, 'fsyncSync', (fd) => {
      if (!injected && fdPaths.get(fd) === tmpLog) {
        injected = true;
        b.load();
        bFd = realOpen(walPath, 'a');
      }
      return realFsync(fd);
    });
    await a._writeSnapshot();
    t.mock.restoreAll();

    assert.equal(aLost, true, 'A detected the takeover before replacing the log');
    assert.equal(fs.statSync(walPath).ino, inode, 'the log is still the same file');
    assert.equal(fs.existsSync(tmpLog), false, 'no temporary log remains');
    fs.writeSync(bFd, JSON.stringify({ v: b.version + 1, ts: 3, source: 'takeover', ops: [{ op: 'set', path: 'ui/b', value: 'B' }], writer: 'B', fence: 1 }) + '\n');
    fs.fsyncSync(bFd);
    fs.closeSync(bFd);
    let reloaded = makeSG('C', { pid: 1003 });
    reloaded.load();
    assert.equal(reloaded._state.ui?.b, 'B', 'the new owner\'s commit is in the reloaded state');
  });

  it('runs the other exit handlers when another backend took the state just before the exit', () => {
    let source = new URL('../../src/node/state-graph.js', import.meta.url).href;
    let script = `
      import fs from 'node:fs';
      process.env.PORTAL_BACKEND = '1';
      let { getStateGraph } = await import(${JSON.stringify(source)});
      let sg = getStateGraph();
      process.on('exit', () => fs.writeSync(1, 'cleaned'));
      fs.writeFileSync(sg.snapshotPath + '.owner', JSON.stringify({ pid: process.ppid, token: 'other' }));
      process.exit();
    `;
    let output = execFileSync(process.execPath, [
      '--import',
      fileURLToPath(new URL('../setup/isolated-home.js', import.meta.url)),
      '--input-type=module',
      '--eval',
      script,
    ], {
      encoding: 'utf8',
    });
    assert.equal(output, 'cleaned');
  });

  it('with the guard OFF (default) writes always proceed and no owner file is created', () => {
    let a = makeSG('A', { guard: false });
    a.load();
    assert.equal(a._ownsSnapshot(), true, 'no guard → always owner');
    a.commit([{ op: 'set', path: 'ui/q', value: 5 }], 'test');
    a._writeSnapshotSync();
    assert.equal(readSnapshot().ui.q, 5);
    assert.equal(fs.existsSync(ownerPath()), false, 'no ownership file without the guard');
  });
});
