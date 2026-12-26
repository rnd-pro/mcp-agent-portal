import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { newestBase } from '../../src/node/newest-base.js';
import { git, temporaryRepo } from '../setup/shared-copy-repo.js';

let place;
let environment;

// Stands in for ssh: writes its process id and arguments down.
function sshProgram(name, end) {
  let folder = path.join(place.root, 'bin');
  fs.mkdirSync(folder, { recursive: true });
  let file = path.join(folder, name);
  fs.writeFileSync(file, `#!/bin/sh\necho "$$ $@" > '${file}.log'\n${end}\n`, { mode: 0o755 });
  return { file, folder, call: () => (fs.existsSync(`${file}.log`) ? fs.readFileSync(`${file}.log`, 'utf8') : '') };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition) {
  let deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'in time');
    await new Promise(resolve => setImmediate(resolve));
  }
}

beforeEach(() => {
  environment = { PATH: process.env.PATH, GIT_SSH: process.env.GIT_SSH, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND };
  delete process.env.GIT_SSH;
  delete process.env.GIT_SSH_COMMAND;
  place = temporaryRepo();
  git(['remote', 'add', 'origin', 'ssh://host.example/repo.git'], place.repo);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], place.repo);
  git(['branch', '-q', '--set-upstream-to=origin/main', 'main'], place.repo);
});

afterEach(() => {
  for (let [name, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(place.root, { recursive: true, force: true });
});

describe('fetch of a base over ssh', () => {
  it('lets ssh ask nobody, and keeps an ssh command of the user', async () => {
    let standard = sshProgram('ssh', 'exit 1');
    process.env.PATH = `${standard.folder}${path.delimiter}${process.env.PATH}`;
    let later = 0;
    let fetch = () => newestBase(place.repo, 'main', { now: () => (later += 60 * 60_000) });
    assert.match((await fetch()).note, /could not be fetched/);
    assert.match(standard.call(), /-o BatchMode=yes/);

    let own = sshProgram('own-ssh', 'exit 1');
    git(['config', 'core.sshCommand', `${own.file} -i key`], place.repo);
    await fetch();
    assert.match(own.call(), /-i key/);
    assert.doesNotMatch(own.call(), /BatchMode/);

    let named = sshProgram('named-ssh', 'exit 1');
    process.env.GIT_SSH_COMMAND = named.file;
    await fetch();
    assert.match(named.call(), /host\.example/);
  });

  it('ends the ssh of a fetch that takes too long', async context => {
    let slow = sshProgram('slow-ssh', 'exec sleep 60 > /dev/null');
    process.env.GIT_SSH_COMMAND = slow.file;
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let newest = newestBase(place.repo, 'main');
    await until(slow.call);
    let pid = Number(slow.call().split(' ')[0]);
    try {
      context.mock.timers.tick(60_000);
      assert.match((await newest).note, /could not be fetched/);
      await until(() => !isAlive(pid));
    } finally {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
});
