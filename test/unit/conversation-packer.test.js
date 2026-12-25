import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listConversations, restoreConversation } from '../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { startPacker } from '../../src/node/workspace-lifecycle/conversation-packer-process.js';

const SESSION = '3d4e5f60-0000-4000-8000-000000000001';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check, what) {
  for (let left = 400; left; left--) {
    if (check()) return;
    await wait(10);
  }
  assert.fail(`waited too long: ${what}`);
}

describe('the process that packs conversations', () => {
  let root;
  let folders;
  let file;
  let text;
  let packers;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-packer-'));
    folders = {
      projects: path.join(root, 'projects'),
      archive: path.join(root, 'archive'),
    };
    file = path.join(folders.projects, '-tmp-shop', `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    text = `{"image":"${crypto.randomBytes(6_000_000).toString('base64')}"}\n`;
    fs.writeFileSync(file, text);
    packers = [];
  });

  afterEach(async () => {
    for (let packer of packers) packer.stop();
    await until(() => packers.every(packer => packer.ended), 'the end of the packers');
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function start(signal) {
    let packer = startPacker(folders, signal);
    packers.push(packer);
    return packer;
  }

  async function assertComplete() {
    if (!fs.existsSync(file)) await restoreConversation(folders, SESSION);
    assert.equal(fs.readFileSync(file, 'utf8') === text, true);
  }

  it('is recorded with its PID, runs at the lowest priority and ends when it is done', async () => {
    let packer = start();
    let [conversation] = await listConversations(folders.projects);
    let seen = {};
    let result = await packer.pack(conversation, async () => {
      seen.pid = JSON.parse(fs.readFileSync(path.join(folders.archive, 'packer.lock'), 'utf8')).pid;
      seen.isLow = os.getPriority(packer.pid) >= os.constants.priority.PRIORITY_LOW;
      return true;
    });
    assert.equal(result.packed, true);
    assert.deepEqual(seen, {
      pid: packer.pid,
      isLow: true,
    });
    assert.notEqual(packer.pid, process.pid);
    await packer.finish();
    assert.equal(isRunning(packer.pid), false);
    assert.equal(fs.existsSync(path.join(folders.archive, 'packer.lock')), false);
    await assertComplete();
  });

  it('lets only one of them work', async () => {
    let first = start();
    await first.clear();
    await assert.rejects(start().clear(), /another process is packing/);
  });

  for (let [moment, isReached] of [
    ['while it packs', () => fs.existsSync(path.join(folders.archive, `${SESSION}.tar.zst.part`))],
    ['while it asks', () => fs.existsSync(folders.archive) && fs.readdirSync(folders.archive).some(name => name.endsWith('.zst'))],
  ]) {
    it(`loses nothing when it is killed ${moment}`, async () => {
      let packer = start();
      let [conversation] = await listConversations(folders.projects);
      let packing = assert.rejects(packer.pack(conversation, () => new Promise(() => {})), /has ended \(SIGKILL\)/);
      await until(isReached, moment);
      packer.stop();
      await packing;
      assert.equal(packer.ended, true);
      await assertComplete();

      let next = start();
      await next.clear();
      assert.equal(fs.readdirSync(folders.archive).some(name => name.endsWith('.part')), false);
      assert.equal((await next.pack((await listConversations(folders.projects))[0], async () => true)).packed, true);
      await assertComplete();
    });
  }

  it('stops with the signal of the Portal', async () => {
    let ending = new AbortController();
    let packer = start(ending.signal);
    await packer.clear();
    ending.abort();
    await until(() => packer.ended, 'the end after the signal');
    assert.equal(isRunning(packer.pid), false);
  });

  it('ends with a parent that was killed', async () => {
    let script = `
      let { startPacker } = await import(${JSON.stringify(new URL('../../src/node/workspace-lifecycle/conversation-packer-process.js', import.meta.url).href)});
      let packer = startPacker(${JSON.stringify(folders)});
      await packer.clear();
      console.log(packer.pid);
      setInterval(() => {}, 1000);
    `;
    let parent = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let [line] = await Promise.race([once(parent.stdout, 'data'), once(parent, 'exit')]);
    let pid = Number(line);
    assert.equal(isRunning(pid), true);
    parent.kill('SIGKILL');
    await until(() => !isRunning(pid), 'the end of the packer without its parent');
  });
});
