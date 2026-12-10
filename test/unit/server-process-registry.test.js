import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { ServerProcessRegistry, stopOrphanedServers } from '../../src/node/proxy/server-process-registry.js';
import { isProcessAlive } from '../../src/node/ops/process.js';

let children = [];
let dirs = [];

function makeDir() {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-servers-'));
  dirs.push(dir);
  return dir;
}

function spawnServer(script = 'setInterval(() => {}, 1000)') {
  let child = spawn(process.execPath, ['-e', script], {
    stdio: 'ignore',
    detached: true,
  });
  children.push(child);
  return child;
}

async function deadPid() {
  let child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return child.pid;
}

async function waitForExit(pid) {
  for (let i = 0; i < 50 && isProcessAlive(pid); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isProcessAlive(pid);
}

afterEach(() => {
  for (let child of children) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }
  for (let dir of dirs) fs.rmSync(dir, {
    recursive: true,
    force: true,
  });
  children = [];
  dirs = [];
});

describe('stopOrphanedServers', () => {
  it('stops the servers of a backend that died without cleanup', async () => {
    let dir = makeDir();
    let server = spawnServer();
    let registry = new ServerProcessRegistry(dir, await deadPid());
    registry.add('project-graph', server.pid);

    let stopped = stopOrphanedServers(dir);

    assert.deepEqual(stopped.map((entry) => entry.name), ['project-graph']);
    assert.ok(await waitForExit(server.pid));
    assert.equal(fs.existsSync(registry.file), false);
  });

  it('kills a server that ignores SIGTERM', async () => {
    let dir = makeDir();
    let server = spawnServer('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)');
    await new Promise((resolve) => setTimeout(resolve, 300));
    new ServerProcessRegistry(dir, await deadPid()).add('project-graph', server.pid);

    stopOrphanedServers(dir, { killAfterMs: 200 });

    assert.ok(isProcessAlive(server.pid));
    assert.ok(await waitForExit(server.pid));
  });

  it('leaves the servers of a running backend alone', async () => {
    let dir = makeDir();
    let owner = spawnServer();
    let server = spawnServer();
    new ServerProcessRegistry(dir, owner.pid).add('project-graph', server.pid);

    assert.deepEqual(stopOrphanedServers(dir), []);
    assert.ok(isProcessAlive(server.pid));
  });

  it('does not signal a pid that now belongs to a different process', async () => {
    let dir = makeDir();
    let other = spawnServer();
    let registry = new ServerProcessRegistry(dir, await deadPid());
    registry.add('project-graph', other.pid);
    let [entry] = JSON.parse(fs.readFileSync(registry.file, 'utf8'));
    entry.startedAt -= 60 * 60 * 1000;
    fs.writeFileSync(registry.file, JSON.stringify([entry]));

    assert.deepEqual(stopOrphanedServers(dir), []);
    assert.ok(isProcessAlive(other.pid));
  });

  it('removes the record once its servers have exited', async () => {
    let dir = makeDir();
    let server = spawnServer();
    let registry = new ServerProcessRegistry(dir);
    registry.add('agent-pool', server.pid);
    assert.ok(fs.existsSync(registry.file));

    registry.remove(server.pid);
    assert.equal(fs.existsSync(registry.file), false);
  });
});
