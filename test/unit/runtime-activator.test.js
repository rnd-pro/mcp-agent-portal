import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runActivation, runOfflineRollback } from '../../src/node/runtime-continuity/activator.js';
import { advanceActivation, createActivation, readActivation } from '../../src/node/runtime-continuity/activation-record.js';
import { readGeneration } from '../../src/node/runtime-continuity/generation.js';
import { processExists, readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { healthGate, processState, startRelease, stopProcess } from '../../src/node/runtime-continuity/release-launch.js';
import { readRuntimeHealth } from '../../src/node/runtime-continuity/runtime-health.js';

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
if (manifest.hangs) {
  fs.writeFileSync(path.join(releaseDir, 'pid'), String(process.pid));
  process.on('SIGTERM', () => {});
  await new Promise(() => setInterval(() => {}, 1000));
}
let record = claimGeneration({
  stateDir: process.env.PORTAL_STATE_DIR,
  identity: { ...manifest, releaseDir },
  expected: Number(process.env.PORTAL_RUNTIME_GENERATION),
});
http.createServer((request, response) => {
  response.end(JSON.stringify({
    identity: { generation: record.generation, commit: manifest.commit },
    pid: process.pid,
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

  // A `ps` that answers `reads` more times and then fails, as it does on a host where it hangs until its timeout. It
  // answers again after `failures`.
  async function withFailingPs(reads, work, failures = Infinity) {
    let binDir = path.join(tmpDir, 'bin');
    let left = path.join(binDir, 'left');
    let failuresLeft = path.join(binDir, 'failures');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(left, 'x'.repeat(reads));
    fs.rmSync(failuresLeft, { force: true });
    if (Number.isFinite(failures)) fs.writeFileSync(failuresLeft, 'x'.repeat(failures));
    fs.writeFileSync(path.join(binDir, 'ps'), `#!/bin/sh
left=$(cat '${left}')
if [ -n "$left" ]; then
  printf %s "\${left#x}" > '${left}'
elif [ ! -e '${failuresLeft}' ]; then
  exit 1
else
  failures=$(cat '${failuresLeft}')
  if [ -n "$failures" ]; then
    printf %s "\${failures#x}" > '${failuresLeft}'
    exit 1
  fi
fi
exec /bin/ps "$@"
`, { mode: 0o755 });
    let previousPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
    try {
      return await work();
    } finally {
      process.env.PATH = previousPath;
    }
  }

  it('does not call a process stopped while the process table cannot be read', async () => {
    let child = spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => setTimeout(() => process.exit(0), 700));
      setInterval(() => {}, 1000);
      process.stdout.write('ready');
    `], { stdio: ['ignore', 'pipe', 'ignore'] });
    await once(child.stdout, 'data');
    let identity = readProcessIdentity(child.pid);
    started.push(identity);
    let result = await withFailingPs(1, () => stopProcess(identity, { graceMs: 5_000 }));
    assert.equal(processExists(child.pid), false, 'the process is still running');
    assert.equal(result, 'stopped');
  });

  it('reads the process table again before it gives up, and tells an unproven end from no signal', async () => {
    let start = async (onTerm) => {
      let child = spawn(process.execPath, ['-e', `
        process.on('SIGTERM', () => ${onTerm});
        setInterval(() => {}, 1000);
        process.stdout.write('ready');
      `], { stdio: ['ignore', 'pipe', 'ignore'] });
      await once(child.stdout, 'data');
      let identity = readProcessIdentity(child.pid);
      started.push(identity);
      return identity;
    };
    // An end that is proven returns at once, whatever the limit; only the unproven ones take the whole time.
    let patient = { graceMs: 60_000, proofMs: 60_000 };
    let options = { graceMs: 200, proofMs: 200 };
    let ending = await start('process.exit(0)');
    assert.equal(await withFailingPs(0, () => stopProcess(ending, patient), 2), 'stopped');
    let staying = await start('{}');
    assert.equal(await withFailingPs(0, () => stopProcess(staying, options)), 'unknown');
    assert.equal(await withFailingPs(1, () => stopProcess(staying, options)), 'unproven');
    assert.equal(processExists(staying.pid), true, 'a process that is not proven the same is not killed');
    let late = await start('setTimeout(() => process.exit(0), 500)');
    assert.equal(await withFailingPs(1, () => stopProcess(late, { ...patient, graceMs: 0 })), 'stopped');
  });

  it('ends a hanging candidate before it starts the previous release, also without the process table', async () => {
    let current = release('current', { commit: 'a'.repeat(40) });
    let candidate = release('candidate', { commit: 'b'.repeat(40), hangs: true });
    let identity = await startCurrent(current);
    drainedActivation('act-hangs', current, candidate, identity);
    // One read names the current release; the identity of the candidate stays unknown.
    let code = await withFailingPs(1, () => runActivation(stateDir, 'act-hangs'));
    let record = readActivation(stateDir, 'act-hangs');
    let answer = await readRuntimeHealth(PORT);
    started.push(readProcessIdentity(answer.pid));
    let candidatePid = Number(fs.readFileSync(path.join(candidate.releaseDir, 'pid'), 'utf8'));
    assert.equal(processExists(candidatePid), false, 'the candidate still runs');
    assert.deepEqual([code, record.phase, record.history.at(-1).detail?.candidateStop], [2, 'rolled_back', 'stopped']);
    assert.equal(answer.identity.commit, current.commit);
  });

  it('starts no candidate beside a generation it cannot prove stopped', async () => {
    let current = release('current', { commit: 'a'.repeat(40) });
    let candidate = release('candidate', { commit: 'b'.repeat(40) });
    let identity = await startCurrent(current);
    drainedActivation('act-unread', current, candidate, identity);
    let code = await withFailingPs(0, () => runActivation(stateDir, 'act-unread'));
    assert.equal(code, 1);
    assert.equal(readActivation(stateDir, 'act-unread').phase, 'failed');
    assert.equal(readGeneration(stateDir).generation, 1);
    assert.equal((await readRuntimeHealth(PORT)).identity.commit, current.commit);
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
    let answer = await readRuntimeHealth(PORT);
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
    assert.equal((await readRuntimeHealth(PORT)).identity.commit, candidate.commit);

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
    let answer = await readRuntimeHealth(PORT);
    started.push(readGeneration(stateDir).process);
    assert.deepEqual([answer.identity.commit, answer.identity.generation], [current.commit, 3]);
  });
});
