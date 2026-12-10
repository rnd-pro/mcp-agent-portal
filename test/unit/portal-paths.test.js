import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  portalConfigPath,
  portalSettingsDir,
  portalStateDir,
  portalStatePath,
} from '../../src/node/ops/portal-paths.js';
import { getRuntimeDir } from '../../src/node/ops/runtime.js';

const CONFIG_STORE = fileURLToPath(new URL('../../src/node/config-store.js', import.meta.url));
const ENV_KEYS = [
  'PORTAL_CONFIG_PATH',
  'PORTAL_STATE_DIR',
  'AGENT_PORTAL_CONFIG_DIR',
  'AGENT_PORTAL_RUNTIME_DIR',
];

describe('portal settings and state paths', () => {
  let saved;
  let tmpDir;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (let key of ENV_KEYS) delete process.env[key];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-paths-'));
  });

  afterEach(() => {
    for (let key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('keeps settings and state in ~/.agent-portal by default', () => {
    let shared = path.join(os.homedir(), '.agent-portal');

    assert.equal(portalConfigPath(), path.join(shared, 'agent-portal.json'));
    assert.equal(portalSettingsDir(), shared);
    assert.equal(portalStateDir(), shared);
  });

  it('moves the state, not the settings, with PORTAL_STATE_DIR', () => {
    let stateDir = path.join(tmpDir, 'app-state');
    process.env.PORTAL_STATE_DIR = stateDir;

    assert.equal(portalConfigPath(), path.join(os.homedir(), '.agent-portal', 'agent-portal.json'));
    assert.equal(portalSettingsDir(), path.join(os.homedir(), '.agent-portal'));
    assert.equal(portalStatePath(['mcp-servers']), path.join(stateDir, 'mcp-servers'));
    assert.ok(getRuntimeDir({
      projectRoot: '/work/demo',
    }).startsWith(path.join(stateDir, 'projects', 'demo-')));
  });

  it('lets PORTAL_STATE_DIR win over AGENT_PORTAL_CONFIG_DIR for the projects folder', () => {
    process.env.AGENT_PORTAL_CONFIG_DIR = path.join(tmpDir, 'config-home');
    assert.ok(getRuntimeDir({
      projectRoot: '/work/demo',
    }).startsWith(path.join(tmpDir, 'config-home', 'projects')));

    process.env.PORTAL_STATE_DIR = path.join(tmpDir, 'app-state');
    assert.ok(getRuntimeDir({
      projectRoot: '/work/demo',
    }).startsWith(path.join(tmpDir, 'app-state', 'projects')));
  });

  it('keeps every change when two processes write the shared settings at once', async () => {
    let configPath = path.join(tmpDir, 'agent-portal.json');
    fs.writeFileSync(configPath, JSON.stringify({
      agentPortal: {
        teamMemoryRoot: '/team-memory',
      },
    }));
    let writer = name => new Promise((resolve, reject) => {
      let script = `
        let { setProviderModels } = await import(${JSON.stringify(CONFIG_STORE)});
        for (let index = 0; index < 25; index += 1) setProviderModels('${name}-' + index, ['m']);
      `;
      let child = spawn(process.execPath, [
        '--input-type=module',
        '-e',
        script,
      ], {
        env: {
          ...process.env,
          PORTAL_CONFIG_PATH: configPath,
        },
        stdio: 'inherit',
      });
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
    });

    await Promise.all([
      writer('app'),
      writer('terminal'),
    ]);

    let config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(Object.keys(config.providerModels).length, 50);
    assert.equal(config.agentPortal.teamMemoryRoot, '/team-memory');
  });
});
