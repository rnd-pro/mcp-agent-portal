import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runActivation, runOfflineRollback } from '../../src/node/runtime-continuity/activator.js';
import { advanceActivation, createActivation, readActivation } from '../../src/node/runtime-continuity/activation-record.js';
import { readGeneration } from '../../src/node/runtime-continuity/generation.js';
import { getJson, healthGate, processState, startRelease, stopProcess } from '../../src/node/runtime-continuity/release-launch.js';

// The one-shot activator (M4) against stand-in releases: each release's backend claims the next generation and
// answers the health route the gate reads. A broken candidate is rolled back to the previous release, and a
// rollback also runs with no Portal up. Ports come from the range reserved for these tests.

const GENERATION_MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/node/runtime-continuity/generation.js');
const PORT = 49131;
const ROLLBACK_LIMIT_MS = 30_000;

const STAND_IN_BACKEND = `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimGeneration } from ${JSON.stringify(GENERATION_MODULE)};

let releaseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
let manifest = JSON.parse(fs.readFileSync(path.join(releaseDir, 'release.json'), 'utf8'));
if (manifest.broken) process.exit(3);
let record = claimGeneration({
  stateDir: process.env.PORTAL_STATE_DIR,
  identity: { ...manifest, releaseDir },
  expected: Number(process.env.PORTAL_RUNTIME_GENERATION),
});
http.createServer((request, response) => {
  response.end(JSON.stringify({
    identity: { generation: record.generation, commit: manifest.commit },
    health: { ok: true, checks: [] },
  }));
}).listen(Number(process.env.AGENT_PORTAL_PORT), '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`;

describe('one-shot runtime activator', () => {
  let tmpDir;
  let stateDir;
  let previousStateDir;
  let started;

  function release(name, manifest) {
    let dir = path.join(tmpDir, name);
    fs.mkdirSync(path.join(dir, 'src', 'node', 'server'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(dir, 'src', 'node', 'server', 'backend.js'), STAND_IN_BACKEND);
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({
      version: '0.0.0-test',
      stateSchema: 1,
      ...manifest,
    }));
    return {
      commit: manifest.commit,
      releaseDir: dir,
    };
  }

  async function startCurrent(current) {
    let launched = startRelease({
      releaseDir: current.releaseDir,
      projectRoot: tmpDir,
      port: PORT,
      generation: 1,
      activationId: null,
      logFile: path.join(tmpDir, 'current.log'),
    });
    started.push(launched.identity);
    let gate = await healthGate({
      port: PORT,
      expect: {
        generation: 1,
        commit: current.commit,
      },
      timeoutMs: 10_000,
      intervalMs: 50,
    });
    assert.equal(gate.ok, true, gate.reason);
    return launched.identity;
  }

  function drainedActivation(id, current, candidate, fromProcess) {
    createActivation(stateDir, {
      id,
      candidate,
      previous: current,
      fromGeneration: 1,
      fromProcess,
      snapshotId: 'snap-test',
      cardId: null,
      cardVersion: null,
      commandId: null,
      actor: 'test',
      port: PORT,
      projectRoot: tmpDir,
      healthTimeoutMs: 3_000,
    }, Date.now());
    advanceActivation(stateDir, id, 'drained', Date.now());
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-activator-'));
    stateDir = path.join(tmpDir, 'state');
    previousStateDir = process.env.PORTAL_STATE_DIR;
    process.env.PORTAL_STATE_DIR = stateDir;
    started = [];
  });

  afterEach(async () => {
    for (let identity of started) await stopProcess(identity, {
      graceMs: 2_000,
    });
    if (previousStateDir === undefined) delete process.env.PORTAL_STATE_DIR;
    else process.env.PORTAL_STATE_DIR = previousStateDir;
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('rolls a candidate that fails its health gate back to the previous release within the limit', async () => {
    let current = release('release-a', {
      commit: 'a'.repeat(40),
    });
    let candidate = release('release-b', {
      commit: 'b'.repeat(40),
      broken: true,
    });
    let fromProcess = await startCurrent(current);
    drainedActivation('act-broken', current, candidate, fromProcess);

    let code = await runActivation(stateDir, 'act-broken');
    let record = readActivation(stateDir, 'act-broken');
    started.push(record.result?.process);
    assert.equal(code, 2);
    assert.equal(record.phase, 'rolled_back');
    assert.ok(record.result.rollbackMs <= ROLLBACK_LIMIT_MS, `rollback took ${record.result.rollbackMs} ms`);
    assert.notEqual(processState(fromProcess), 'alive', 'the previous generation was stopped first');
    let answer = await getJson(PORT, '/api/runtime/continuity');
    assert.equal(answer.identity.commit, current.commit, 'the previous release serves again');
    assert.equal(answer.identity.generation, readGeneration(stateDir).generation);
  });

  it('commits a healthy candidate, and rolls back with Portal down', async () => {
    let current = release('release-a', {
      commit: 'a'.repeat(40),
    });
    let candidate = release('release-b', {
      commit: 'b'.repeat(40),
    });
    let fromProcess = await startCurrent(current);
    drainedActivation('act-good', current, candidate, fromProcess);

    let code = await runActivation(stateDir, 'act-good');
    let record = readActivation(stateDir, 'act-good');
    started.push(record.result.process);
    assert.equal(code, 0);
    assert.deepEqual([record.phase, record.result.generation], ['committed', 2]);
    assert.equal((await getJson(PORT, '/api/runtime/continuity')).identity.commit, candidate.commit);

    // Portal is down (the new generation stopped); the owner rolls back from a shell.
    await stopProcess(record.result.process);
    let rollbackStart = Date.now();
    let rolledBack = await runOfflineRollback({
      stateDir,
      healthTimeoutMs: 5_000,
    });
    let elapsed = Date.now() - rollbackStart;
    assert.equal(rolledBack, 0);
    assert.ok(elapsed <= ROLLBACK_LIMIT_MS, `offline rollback took ${elapsed} ms`);
    let answer = await getJson(PORT, '/api/runtime/continuity');
    started.push(readGeneration(stateDir).process);
    assert.deepEqual([answer.identity.commit, answer.identity.generation], [current.commit, 3]);
  });
});
