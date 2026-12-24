import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { processState, waitStopped } from '../../src/node/runtime-continuity/desktop-process.js';
import { handoverFile, readHandover, runDesktopRecovery, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
import { HELPER_FILES } from '../../src/node/runtime-continuity/desktop-handover.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';

// The update helper replaces the app only after the old process is proven gone.

describe('process check of the desktop update helper', () => {
  let tmpDir;
  let child;
  let identity;

  function fakePs(name, script) {
    let file = path.join(tmpDir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return file;
  }

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-recovery-'));
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); process.stdout.write("ready");'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await once(child.stdout, 'data');
    identity = readProcessIdentity(child.pid);
  });

  afterEach(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      let exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('tells a running process from a reused PID', () => {
    assert.equal(processState(identity), 'running');
    assert.equal(processState({ ...identity, startedAt: identity.startedAt - 60_000 }), 'gone');
  });

  it('does not take a live process for a gone one when ps fails, hangs or answers late', async () => {
    let failing = { ps: fakePs('failing', 'exit 1') };
    let hanging = {
      ps: fakePs('hanging', 'exec sleep 30'),
      timeoutMs: 300,
    };
    let late = { ps: fakePs('late', 'sleep 4\nexec /bin/ps "$@"') };
    let startedAt = Date.now();
    assert.equal(processState(identity, failing), 'unknown');
    assert.equal(processState(identity, hanging), 'unknown');
    assert.ok(Date.now() - startedAt < 3_000, 'the hanging ps was not cut off');
    assert.equal(processState(identity, late), 'running');
    await assert.rejects(waitStopped(identity, 400, failing), /not proven stopped/);
  });

  it('proves the end of a process without ps', async () => {
    let exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    await waitStopped(identity, 1_000, { ps: fakePs('failing', 'exit 1') });
  });

  it('runs from its copy outside the app', () => {
    for (let name of HELPER_FILES) {
      fs.copyFileSync(new URL(`../../src/node/runtime-continuity/${name}`, import.meta.url), path.join(tmpDir, name));
    }
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"type":"module"}');
    let env = { ...process.env };
    delete env.AGENT_PORTAL_TASK_SECRET;
    let helper = spawnSync(process.execPath, [path.join(tmpDir, 'desktop-helper.js'), path.join(tmpDir, 'state'), 'recover'], {
      encoding: 'utf8',
      env,
    });
    assert.match(helper.stderr, /No matching desktop handover/);

    let stateDir = path.join(tmpDir, 'state');
    let workDir = path.join(tmpDir, 'work');
    let lock = path.join(workDir, 'helper.lock');
    fs.mkdirSync(workDir);
    writeDurable(handoverFile(stateDir), { id: 'change-1', stateDir, workDir, phase: 'snapshotting', previousBundle: workDir });
    let recover = (holder) => {
      fs.writeFileSync(lock, JSON.stringify(holder));
      let { stderr } = spawnSync(process.execPath, [path.join(tmpDir, 'desktop-helper.js'), stateDir, 'recover'], {
        encoding: 'utf8',
        env,
      });
      return [stderr, fs.existsSync(lock)];
    };
    let [refused, kept] = recover(identity);
    assert.match(refused, /Another helper works on this handover.*helper\.lock \(PID \d+, 0 min old\)/);
    assert.equal(kept, true);
    let [went, left] = recover({ ...identity, startedAt: identity.startedAt - 60_000 });
    assert.match(went, /Removed the lock of an ended helper[^]*No complete snapshot/);
    assert.equal(left, false);
  });

  it('keeps the reason of a rollback in the record', async () => {
    let stateDir = path.join(tmpDir, 'state');
    let workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(path.join(stateDir, 'runtime-continuity'), { recursive: true });
    fs.mkdirSync(workDir);
    fs.writeFileSync(path.join(workDir, 'snapshot.json'), '{}');
    let gone = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(path.join(stateDir, 'runtime-continuity', 'desktop-supervisor.lock'), String(gone));
    fs.writeFileSync(path.join(stateDir, 'runtime-continuity', 'generation.json'), JSON.stringify({ generation: 5, process: null }));
    let reasonAfter = async (recover, change) => {
      writeDurable(handoverFile(stateDir), {
        id: 'change-1', stateDir, workDir, fromGeneration: 4, desktopProcess: { ...identity, pid: gone }, ...change,
      });
      await assert.rejects(runDesktopRecovery(stateDir, recover));
      let record = readHandover(stateDir);
      assert.notEqual(record.phase, change.phase, 'the rollback has begun');
      return record.reason;
    };
    assert.equal(await reasonAfter(false, { phase: 'stop_desktop' }), 'The runtime restarted during the drain.');
    assert.equal(await reasonAfter(true, { phase: 'replacing' }), 'The update was interrupted in the phase replacing.');
    assert.equal(await reasonAfter(true, { phase: 'restoring', reason: 'Desktop health gate failed.' }), 'Desktop health gate failed.');
  });
});
