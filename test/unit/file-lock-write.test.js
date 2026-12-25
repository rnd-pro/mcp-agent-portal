import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { tryFileLock, withFileLockSync, writeJsonAtomic } from '../../src/node/ops/file-lock.js';

test('a failed atomic write leaves no temporary file and keeps its error', (t) => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let target = path.join(dir, 'records.json');
  fs.mkdirSync(path.join(target, 'occupied'), { recursive: true });
  assert.throws(() => writeJsonAtomic(target, []), error => /^E/.test(error.code));
  assert.deepEqual(fs.readdirSync(dir), ['records.json']);
});

test('a lock without a readable holder is broken once it is old, whatever the limit for a holder', (t) => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unreadable-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let lockPath = path.join(dir, 'lease.lock');
  for (let content of ['', '{"pid":12']) {
    fs.writeFileSync(lockPath, content);
    let setAge = (ageMs) => fs.utimesSync(lockPath, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
    setAge(8_000);
    assert.equal(tryFileLock(lockPath, { staleMs: Infinity }), null);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), content);
    setAge(11_000);
    let release = tryFileLock(lockPath, { staleMs: Infinity });
    assert.ok(release);
    assert.equal(tryFileLock(lockPath, { staleMs: Infinity }), null);
    release();
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('a lock moved aside by a late breaker keeps others out and is free again after its release', (t) => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moved-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let lockPath = path.join(dir, 'lease.lock');
  let run = (fn, timeoutMs) => withFileLockSync(lockPath, fn, { timeoutMs, staleMs: Infinity });
  let rename = fs.renameSync;
  let moved = false;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483646, host: os.hostname(), acquiredAt: Date.now() }));
  // The breaker has read a dead holder; before it moves the lock, another process takes it.
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (moved) return rename(from, to);
    moved = true;
    return run(() => {
      rename(from, to);
      assert.throws(() => run(() => assert.fail('two holders'), 50), /Timed out/);
    }, 300);
  });
  assert.equal(run(() => 'entered', 300), 'entered');
  assert.deepEqual(fs.readdirSync(dir), []);
});
