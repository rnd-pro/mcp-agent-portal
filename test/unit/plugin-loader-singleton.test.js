import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PluginLoader } from '../../src/node/plugins/plugin-loader.js';
import { portalSettingsDir } from '../../src/node/ops/portal-paths.js';

function watcherPlugin() {
  let plugin = {
    singleton: true,
    runs: 0,
    async init() {
      plugin.runs += 1;
    },
    async destroy() {
      plugin.runs -= 1;
    },
  };
  return plugin;
}

describe('plugin loader singleton plugins', () => {
  let tmpDir;
  let previousConfigPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-singleton-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'agent-portal.json');
  });

  afterEach(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('runs a singleton plugin in one backend and hands it over when that backend stops', async () => {
    let plugin = watcherPlugin();
    let first = new PluginLoader();
    let second = new PluginLoader();

    await first._start('watcher', plugin, {});
    await second._start('watcher', plugin, {});

    assert.equal(plugin.runs, 1);
    assert.ok(first.activePlugins.has('watcher'));
    assert.ok(second.standbyPlugins.has('watcher'));

    await second.takeOverStandby();
    assert.equal(plugin.runs, 1);

    await first.destroyAll();
    await second.takeOverStandby();

    assert.equal(plugin.runs, 1);
    assert.ok(second.activePlugins.has('watcher'));
    assert.equal(second.standbyTimer, null);
    await second.destroyAll();
  });

  it('takes over a lease left by a backend that died without releasing it', async () => {
    let lockPath = path.join(portalSettingsDir(), 'plugin-leases', 'watcher.lock');
    fs.mkdirSync(path.dirname(lockPath), {
      recursive: true,
    });
    let dead = spawnSync(process.execPath, [
      '-e',
      'process.stdout.write(String(process.pid))',
    ]);
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: Number(dead.stdout.toString()),
      host: os.hostname(),
      acquiredAt: Date.now(),
    }));
    let plugin = watcherPlugin();
    let loader = new PluginLoader();

    await loader._start('watcher', plugin, {});

    assert.equal(plugin.runs, 1);
    await loader.destroyAll();
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('starts plugins without the singleton flag in every backend', async () => {
    let plugin = {
      runs: 0,
      async init() {
        plugin.runs += 1;
      },
    };
    let first = new PluginLoader();
    let second = new PluginLoader();

    await first._start('alerts', plugin, {});
    await second._start('alerts', plugin, {});

    assert.equal(plugin.runs, 2);
  });
});
