import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerLocal } from '../../src/node/server/mdns.js';

const HOST = 'portal.local';
const ANNOUNCER = `/usr/bin/dns-sd -P Project Graph _http._tcp  80 ${HOST} 127.0.0.1`;

describe('macOS mDNS announcer', () => {
  let platform;
  let stateDir;
  let spawned;
  let commandLines;
  let liveProcesses;
  let signals;
  let nextPid;

  function recordFile() {
    return path.join(stateDir, `mdns-${HOST}.json`);
  }

  function writeRecord(record) {
    fs.writeFileSync(recordFile(), JSON.stringify(record));
  }

  beforeEach(() => {
    platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', {
      value: 'darwin',
    });
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdns-announcer-'));
    spawned = [];
    commandLines = new Map();
    liveProcesses = new Set();
    signals = [];
    nextPid = 70000;

    mock.method(childProcess, 'spawn', (command, args) => {
      let child = new EventEmitter();
      child.pid = nextPid++;
      child.exitCode = null;
      child.signalCode = null;
      child.command = command;
      child.args = args;
      child.killed = false;
      child.unref = () => {};
      child.kill = () => {
        child.killed = true;
        child.signalCode = 'SIGTERM';
        return true;
      };
      spawned.push(child);
      return child;
    });
    mock.method(childProcess, 'execFileSync', (command, args) => {
      assert.equal(command, 'ps');
      let pid = Number(args.at(-1));
      if (!commandLines.has(pid)) throw new Error('no such process');
      return `${commandLines.get(pid)}\n`;
    });
    mock.method(childProcess, 'execSync', () => {
      throw new Error('execSync must not be used');
    });
    mock.method(process, 'kill', (pid, signal) => {
      if (signal === 0) {
        if (liveProcesses.has(pid)) return true;
        throw Object.assign(new Error('ESRCH'), {
          code: 'ESRCH',
        });
      }
      signals.push({
        pid,
        signal,
      });
      return true;
    });
  });

  afterEach(() => {
    mock.restoreAll();
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(stateDir, {
      recursive: true,
      force: true,
    });
  });

  it('starts its own dns-sd child and records it beside the gateway state', () => {
    let advert = registerLocal(HOST, 80, stateDir);

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].command, 'dns-sd');
    assert.ok(spawned[0].args.includes(HOST));
    assert.deepEqual(JSON.parse(fs.readFileSync(recordFile(), 'utf8')), {
      pid: spawned[0].pid,
      owner: process.pid,
      host: HOST,
    });
    assert.equal(advert.alive(), true);
    assert.deepEqual(signals, []);
    advert.cleanup();
  });

  it('stops only the recorded announcer of an earlier run after checking its command line', () => {
    let stalePid = 61001;
    let otherAnnouncer = 61002;
    commandLines.set(stalePid, ANNOUNCER);
    commandLines.set(otherAnnouncer, '/usr/bin/dns-sd -P Project Graph _http._tcp  80 project-graph.local 127.0.0.1');
    writeRecord({
      pid: stalePid,
      owner: 61000,
      host: HOST,
    });

    let advert = registerLocal(HOST, 80, stateDir);

    assert.deepEqual(signals, [
      {
        pid: stalePid,
        signal: undefined,
      },
    ]);
    advert.cleanup();
  });

  it('leaves a recorded PID alone when its command line is no longer the announcer for this host', () => {
    commandLines.set(62001, 'node /srv/other/server.js');
    writeRecord({
      pid: 62001,
      owner: 62000,
      host: HOST,
    });
    let first = registerLocal(HOST, 80, stateDir);
    first.cleanup();

    commandLines.set(62002, '/usr/bin/dns-sd -P Project Graph _http._tcp  80 project-graph.local 127.0.0.1');
    writeRecord({
      pid: 62002,
      owner: 62000,
      host: HOST,
    });
    let second = registerLocal(HOST, 80, stateDir);
    second.cleanup();

    assert.deepEqual(signals, []);
  });

  it('leaves an announcer whose recording process still runs', () => {
    liveProcesses.add(63000);
    commandLines.set(63001, ANNOUNCER);
    writeRecord({
      pid: 63001,
      owner: 63000,
      host: HOST,
    });

    let advert = registerLocal(HOST, 80, stateDir);
    advert.cleanup();

    assert.deepEqual(signals, []);
  });

  it('cleanup stops its own child and removes its record', () => {
    let advert = registerLocal(HOST, 80, stateDir);
    let child = spawned[0];

    advert.cleanup();

    assert.equal(child.killed, true);
    assert.equal(advert.alive(), false);
    assert.equal(fs.existsSync(recordFile()), false);
  });

  it('a second registration for the same host replaces its own earlier child only', () => {
    let first = registerLocal(HOST, 80, stateDir);
    let second = registerLocal(HOST, 80, stateDir);

    assert.equal(spawned[0].killed, true);
    assert.equal(spawned[1].killed, false);
    assert.equal(first.alive(), false);
    assert.equal(second.alive(), true);
    assert.equal(JSON.parse(fs.readFileSync(recordFile(), 'utf8')).pid, spawned[1].pid);

    first.cleanup();
    assert.equal(fs.existsSync(recordFile()), true);
    second.cleanup();
    assert.deepEqual(signals, []);
  });

  it('never matches processes by name pattern', () => {
    let source = fs.readFileSync(new URL('../../src/node/server/mdns.js', import.meta.url), 'utf8');
    let backend = fs.readFileSync(new URL('../../src/node/server/backend.js', import.meta.url), 'utf8');

    for (let text of [source, backend]) {
      assert.doesNotMatch(text, /\bpkill\b|\bpgrep\b|\bkillall\b/);
    }
  });
});
