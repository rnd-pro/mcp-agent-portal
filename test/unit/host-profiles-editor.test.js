// The resource editor's operation profiles: a saved profile survives a reload, keeps every other setting,
// refuses invalid values and stale edits, and is the profile Agent Pool applies to the next operation.
// Runs under the isolated-home preload: the settings file is in the test's temporary home.
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { portalConfigPath } from '../../src/node/ops/portal-paths.js';
import { readConfig } from '../../src/node/config-store.js';
import { readHostProfiles, saveHostBudget, saveHostProfiles } from '../../src/node/resource-policy/host-profiles.js';
import { readHostResourcesPolicy, resolveVector } from '../../packages/agent-pool-mcp/src/operations/profiles.js';

function writeSettings(value) {
  fs.mkdirSync(portalConfigPath().replace(/\/[^/]+$/, ''), { recursive: true });
  fs.writeFileSync(portalConfigPath(), JSON.stringify(value, null, 2));
}

describe('operation profiles in the resource editor', () => {
  beforeEach(() => {
    writeSettings({
      mcpServers: {},
      agentPortal: {
        teamMemoryRoot: '/fixture/team-memory',
        hostResources: {
          heartbeatMs: 2000,
        },
      },
    });
  });

  it('lists the eight built-in profiles before anything is saved', () => {
    let data = readHostProfiles();
    assert.deepEqual(data.saved, {});
    for (let name of ['light-test', 'heavy-test', 'cli-e2e', 'build', 'browser', 'install', 'render', 'dev-server']) {
      assert.ok(data.effective[name], name);
      assert.deepEqual(data.effective[name], {
        ...data.builtIn[name],
        exclusive: [...data.builtIn[name].exclusive],
        sandbox: data.effective[name].sandbox,
      });
      assert.equal(data.effective[name].sandbox.network, 'offline', 'a Sandbox run is offline unless its profile says otherwise');
    }
    assert.equal(typeof data.sandbox.ok, 'boolean', 'the editor sees whether the host can provide Sandbox');
  });

  it('stores only valid host budgets independently of concurrent profile edits', () => {
    let { revision } = readHostProfiles();
    assert.deepEqual(saveHostBudget(0), { ok: true, percent: 0 });
    for (let value of [undefined, null, -1, 101, '50', 1.5]) {
      assert.throws(() => saveHostBudget(value), /whole number/);
    }
    assert.equal(readHostResourcesPolicy().budgetPercent, 0);
    let saved = saveHostProfiles({
      baseRevision: revision,
      profiles: { build: { cpu: 6 } },
    });
    assert.equal(saved.ok, true);
    assert.equal(readHostResourcesPolicy().budgetPercent, 0);
    saveHostBudget(50);
    let current = readHostResourcesPolicy();
    assert.equal(current.budgetPercent, 50);
    assert.equal(current.heartbeatMs, 2000);
    assert.equal(current.profiles.build.cpu, 6);
  });

  it('saves a Sandbox policy and refuses one that would widen it', () => {
    let saved = saveHostProfiles({
      baseRevision: readHostProfiles().revision,
      profiles: {
        'cli-e2e': {
          isolation: 'sandbox',
          sandbox: {
            network: 'local',
            readPaths: ['/fixture/project'],
            writePaths: ['work'],
            mcp: 'run-local',
            secrets: 'explicit',
            lifetimeMs: 600_000,
          },
        },
      },
    });
    assert.equal(saved.ok, true);
    let policy = readHostProfiles().effective['cli-e2e'].sandbox;
    assert.equal(policy.network, 'local');
    assert.deepEqual(policy.writePaths, ['work']);
    assert.equal(policy.lifetimeMs, 600_000);
    let invalid = saveHostProfiles({
      profiles: {
        'cli-e2e': {
          sandbox: {
            network: 'internet',
            readPaths: ['relative/path'],
            writePaths: ['../escape'],
          },
        },
      },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.errors.length, 3);
  });

  it('saves, reloads and applies a profile to the next operation', () => {
    let { revision } = readHostProfiles();
    let saved = saveHostProfiles({
      baseRevision: revision,
      profiles: {
        build: {
          cpu: 6,
          ramMb: 6144,
          gpu: 0,
          diskMb: 2048,
          exclusive: [],
          light: false,
        },
      },
    });
    assert.equal(saved.ok, true);
    let reloaded = readHostProfiles();
    assert.equal(reloaded.revision, saved.revision);
    assert.equal(reloaded.effective.build.cpu, 6);
    let config = readConfig();
    assert.equal(config.agentPortal.teamMemoryRoot, '/fixture/team-memory');
    assert.equal(config.agentPortal.hostResources.heartbeatMs, 2000);
    assert.deepEqual(config.mcpServers, {});
    let request = resolveVector(readHostResourcesPolicy(), 'build');
    assert.equal(request.vector.cpu, 6);
    assert.equal(request.vector.ramMb, 6144);
  });

  it('saves an isolation mode; test profiles keep the Isolated minimum and cli-e2e requires Sandbox', () => {
    let saved = saveHostProfiles({
      baseRevision: readHostProfiles().revision,
      profiles: {
        build: {
          isolation: 'sandbox',
        },
        'light-test': {
          isolation: 'standard',
        },
      },
    });
    assert.equal(saved.ok, true);
    let effective = readHostProfiles().effective;
    assert.equal(effective.build.isolation, 'sandbox');
    assert.equal(effective['light-test'].isolation, 'standard');
    assert.equal(effective['light-test'].test, true, 'the test flag still raises it to Isolated at admission');
    assert.equal(effective['cli-e2e'].isolation, 'sandbox');
    let invalid = saveHostProfiles({
      profiles: {
        build: {
          isolation: 'vm',
        },
      },
    });
    assert.equal(invalid.status, 400);
  });

  it('removes the key when every profile is reset', () => {
    saveHostProfiles({
      profiles: {
        render: {
          cpu: 3,
        },
      },
    });
    let saved = saveHostProfiles({
      baseRevision: readHostProfiles().revision,
      profiles: {},
    });
    assert.equal(saved.ok, true);
    assert.equal('profiles' in readConfig().agentPortal.hostResources, false);
    assert.equal(readHostProfiles().effective.render.cpu, readHostProfiles().builtIn.render.cpu);
  });

  it('refuses invalid values and a stale revision without writing', () => {
    let before = fs.readFileSync(portalConfigPath(), 'utf8');
    let invalid = saveHostProfiles({
      profiles: {
        browser: {
          gpu: 2,
          exclusive: ['bad key!'],
        },
      },
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.errors.length, 2);
    let stale = saveHostProfiles({
      baseRevision: 'stale',
      profiles: {
        build: {
          cpu: 1,
        },
      },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, 409);
    assert.equal(fs.readFileSync(portalConfigPath(), 'utf8'), before);
  });
});
