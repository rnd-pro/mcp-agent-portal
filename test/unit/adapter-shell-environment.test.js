import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createClaudeAdapter } from '../../src/node/adapters/claude.js';
import { createCodexAdapter } from '../../src/node/adapters/codex.js';

const NAMES = [
  'PORTAL_STATE_DIR',
  'AGENT_POOL_PROFILE_DIR',
];

describe('shells of the runs the CLI adapters start', () => {
  let dir;
  let saved = { ...process.env };

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-shell-environment-'));
    for (let name of ['claude', 'codex']) {
      fs.writeFileSync(path.join(dir, name), `#!${process.execPath}
require('node:fs').writeFileSync(process.env.STUB_RECORD, JSON.stringify({ args: process.argv.slice(2), env: process.env }));
`, {
        mode: 0o755,
      });
    }
    Object.assign(process.env, {
      PATH: `${dir}${path.delimiter}${saved.PATH}`,
      STUB_RECORD: path.join(dir, 'record.json'),
      PORTAL_STATE_DIR: path.join(dir, 'state'),
      AGENT_POOL_PROFILE_DIR: path.join(dir, 'profile'),
    });
  });

  after(() => {
    for (let name of Object.keys(process.env)) {
      if (!(name in saved)) delete process.env[name];
    }
    Object.assign(process.env, saved);
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  /** What the CLI of the adapter was started with. */
  async function launch(adapter) {
    await adapter.run({
      prompt: 'Say hi',
      cwd: dir,
      timeout: 20,
    });
    let record = JSON.parse(fs.readFileSync(process.env.STUB_RECORD, 'utf8'));
    for (let name of NAMES) assert.equal(record.env[name], process.env[name], 'the CLI itself keeps the path');
    assert.ok(record.env.AGENT_POOL_RUN_HOST, 'agent-pool op finds the ledger');
    return record;
  }

  it('Claude Code unsets the paths of the installation before each shell command', async () => {
    let { env } = await launch(createClaudeAdapter());
    let shell = spawnSync('/bin/sh', ['-c', '. "$CLAUDE_ENV_FILE"; env'], {
      env,
      encoding: 'utf8',
    });
    assert.match(shell.stdout, /^AGENT_POOL_RUN_HOST=/m);
    for (let name of NAMES) assert.doesNotMatch(shell.stdout, new RegExp(`^${name}=`, 'm'));
  });

  it('Codex empties the paths of the installation for its shell commands', async () => {
    let { args } = await launch(createCodexAdapter());
    for (let name of NAMES) assert.ok(args.includes(`shell_environment_policy.set.${name}=""`));
  });
});
