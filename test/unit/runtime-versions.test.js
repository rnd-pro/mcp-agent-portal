import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readBuildIdentity,
  readReleaseManifest,
} from '../../src/node/runtime-continuity/build-identity.js';
import {
  recoveryRefusal,
} from '../../src/node/runtime-continuity/runtime-continuity.js';
import { createCoreRoutes } from '../../src/node/server/routes/core-routes.js';
import { describeServerRuntime } from '../../src/node/proxy/bundled-servers.js';
import {
  buildLocalReleaseManifest,
} from '../../desktop/scripts/stage-portal.mjs';

function makeTempBundle(options = {}) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-runtime-versions-'));
  if (options.portalPkg !== false) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'mcp-agent-portal',
      version: options.portalPkgVersion ?? '1.0.0-alpha.9',
    }));
  }
  if (options.poolDir !== false) {
    let poolDir = path.join(root, 'packages', 'agent-pool-mcp');
    fs.mkdirSync(poolDir, { recursive: true });
    if (options.poolPkg !== false) {
      fs.writeFileSync(path.join(poolDir, 'package.json'), JSON.stringify({
        name: 'agent-pool-mcp',
        version: options.poolPkgVersion ?? '1.7.3',
      }));
    }
  }
  if (options.manifest !== false) {
    fs.writeFileSync(path.join(root, 'release.json'), JSON.stringify(options.manifest));
  }
  return root;
}

async function callRoute(routes, routeKey) {
  let body = '';
  let res = {
    writeHead() {},
    end(chunk) {
      body += chunk || '';
    },
  };
  await routes[routeKey]({}, res);
  return JSON.parse(body);
}

describe('runtime versions and source revisions', () => {
  it('reports installed Portal and bundled Agent Pool versions/revisions across forward update and rollback', () => {
    let release = (version, commit, poolVersion, poolCommit) => makeTempBundle({
      portalPkgVersion: version,
      poolPkgVersion: poolVersion,
      manifest: {
        version,
        commit,
        stateSchema: 1,
        packages: {
          'agent-pool-mcp': {
            version: poolVersion,
            commit: poolCommit,
          },
        },
      },
    });
    let releaseA = release('1.0.0-alpha.9', 'a'.repeat(40), '1.7.3', '1'.repeat(40));
    let releaseB = release('1.0.0-alpha.10', 'b'.repeat(40), '1.7.4', '2'.repeat(40));

    try {
      let bundledLaunch = {
        command: process.execPath,
        args: ['packages/agent-pool-mcp/index.js'],
        bundled: true,
      };

      let initial = readBuildIdentity(releaseA);
      assert.equal(initial.version, '1.0.0-alpha.9');
      assert.equal(initial.commit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      assert.deepEqual(initial.agentPool, {
        version: '1.7.3',
        commit: '1111111111111111111111111111111111111111',
      });
      assert.deepEqual(describeServerRuntime('agent-pool', bundledLaunch, { portalRoot: releaseA }), {
        source: 'bundled',
        version: '1.7.3',
        revision: '1111111111111111111111111111111111111111',
        command: `${process.execPath} packages/agent-pool-mcp/index.js`,
      });

      let updated = readBuildIdentity(releaseB);
      assert.equal(updated.version, '1.0.0-alpha.10');
      assert.equal(updated.commit, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      assert.deepEqual(updated.agentPool, {
        version: '1.7.4',
        commit: '2222222222222222222222222222222222222222',
      });
      assert.equal(
        describeServerRuntime('agent-pool', bundledLaunch, { portalRoot: releaseB }).revision,
        '2222222222222222222222222222222222222222',
      );

      let rolledBack = readBuildIdentity(releaseA);
      assert.equal(rolledBack.version, '1.0.0-alpha.9');
      assert.equal(rolledBack.commit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      assert.deepEqual(rolledBack.agentPool, {
        version: '1.7.3',
        commit: '1111111111111111111111111111111111111111',
      });
    } finally {
      fs.rmSync(releaseA, {
        recursive: true,
        force: true,
      });
      fs.rmSync(releaseB, {
        recursive: true,
        force: true,
      });
    }
  });

  it('rejects malformed or mismatched release metadata without borrowing revisions', (t) => {
    let base = {
      version: '1.0.0-alpha.9',
      commit: 'd'.repeat(40),
      packages: {
        'agent-pool-mcp': {
          version: '1.7.3',
          commit: '3'.repeat(40),
        },
      },
    };
    let bundle = (options) => {
      let dir = makeTempBundle(options);
      t.after(() => fs.rmSync(dir, {
        recursive: true,
        force: true,
      }));
      return dir;
    };
    let unknown = {
      version: null,
      commit: null,
    };
    let launch = {
      command: process.execPath,
      args: ['packages/agent-pool-mcp/index.js'],
      bundled: true,
    };
    for (let options of [
      {
        portalPkg: false,
        poolDir: false,
        manifest: false,
      },
      {
        portalPkg: false,
        manifest: base,
      },
      {
        manifest: {
          ...base,
          version: '1.0.0-alpha.10',
        },
      },
      {
        manifest: {
          ...base,
          commit: 'not-a-sha',
        },
      },
      ...[
        123,
        '',
        {},
      ].map((version) => ({
        manifest: {
          ...base,
          version,
        },
      })),
    ]) {
      let dir = bundle(options);
      let identity = readBuildIdentity(dir);
      assert.equal(identity.version, null);
      assert.equal(identity.commit, null);
      assert.deepEqual(identity.agentPool, unknown);
      assert.equal(describeServerRuntime('agent-pool', launch, { portalRoot: dir }).revision, null);
    }
    let malformed = bundle({ manifest: false });
    fs.writeFileSync(path.join(malformed, 'release.json'), '{not-valid-json');
    assert.equal(readBuildIdentity(malformed).commit, null);
    assert.equal(readReleaseManifest(bundle({
      manifest: {
        ...base,
        commit: 'bad',
      },
    })), null);

    for (let packages of [
      [],
      'bad-packages',
      { 'agent-pool-mcp': null },
      { 'agent-pool-mcp': { version: 123 } },
      { 'agent-pool-mcp': { version: '' } },
      {
        'agent-pool-mcp': {
          version: '1.7.4',
          commit: '3'.repeat(40),
        },
      },
    ]) {
      let dir = bundle({
        manifest: {
          ...base,
          packages,
        },
      });
      assert.deepEqual(readBuildIdentity(dir).agentPool, unknown);
      assert.equal(describeServerRuntime('agent-pool', launch, { portalRoot: dir }).revision, null);
    }
    let dir = bundle({
      manifest: {
        ...base,
        packages: {
          'agent-pool-mcp': {
            version: '1.7.3',
            commit: 'not-a-sha',
          },
        },
      },
    });
    assert.equal(readBuildIdentity(dir).commit, base.commit);
    assert.deepEqual(readBuildIdentity(dir).agentPool, {
      version: '1.7.3',
      commit: null,
    });
  });

  it('rejects matching malformed package and manifest versions at the health boundary', async (t) => {
    let launch = {
      command: process.execPath,
      args: ['packages/agent-pool-mcp/index.js'],
      bundled: true,
    };
    for (let version of [
      'not-a-version',
      '1.2.3 /private/example',
      ' 1.2.3',
      '01.2.3',
      '1.2.3-01',
      '1.2.3-alpha.00+build.1',
    ]) {
      let manifest = {
        version,
        commit: 'a'.repeat(40),
        packages: {
          'agent-pool-mcp': {
            version: '1.7.3',
            commit: 'b'.repeat(40),
          },
        },
      };
      let portal = makeTempBundle({
        portalPkgVersion: version,
        manifest,
      });
      let pool = makeTempBundle({
        poolPkgVersion: version,
        manifest: {
          ...manifest,
          version: '1.0.0-alpha.9',
          packages: {
            'agent-pool-mcp': {
              version,
              commit: 'b'.repeat(40),
            },
          },
        },
      });
      t.after(() => {
        fs.rmSync(portal, {
          recursive: true,
          force: true,
        });
        fs.rmSync(pool, {
          recursive: true,
          force: true,
        });
      });
      assert.equal(readBuildIdentity(portal).version, null);
      assert.equal(readBuildIdentity(portal).commit, null);
      assert.deepEqual(readBuildIdentity(pool).agentPool, {
        version: null,
        commit: null,
      });
      let runtime = describeServerRuntime('agent-pool', launch, { portalRoot: pool });
      assert.equal(runtime.version, null);
      assert.equal(runtime.revision, null);
      let proxy = {
        servers: new Map([['agent-pool', {
          process: {},
          launchInfo: runtime,
        }]]),
        getHealthStatus: () => ({}),
      };
      let health = await callRoute(createCoreRoutes({ proxyManager: proxy }), 'GET /api/health');
      assert.equal(health.runtime.agentPool.version, null);
      assert.equal(health.runtime.agentPool.commit, null);
    }
  });

  it('rejects null Git object IDs while preserving valid commits and SemVer identifiers', (t) => {
    let manifest = {
      version: '1.2.3-alpha.0+build.01',
      commit: 'a0'.repeat(20),
      packages: {
        'agent-pool-mcp': {
          version: '1.7.3-rc.1+001',
          commit: '0b'.repeat(20),
        },
      },
    };
    let root = makeTempBundle({
      portalPkgVersion: manifest.version,
      poolPkgVersion: manifest.packages['agent-pool-mcp'].version,
      manifest,
    });
    t.after(() => fs.rmSync(root, {
      recursive: true,
      force: true,
    }));
    assert.equal(readBuildIdentity(root).commit, manifest.commit);
    assert.equal(readBuildIdentity(root).agentPool.commit, manifest.packages['agent-pool-mcp'].commit);
    manifest.packages['agent-pool-mcp'].commit = '0'.repeat(40);
    fs.writeFileSync(path.join(root, 'release.json'), JSON.stringify(manifest));
    assert.equal(readBuildIdentity(root).agentPool.commit, null);
    manifest.commit = '0'.repeat(40);
    fs.writeFileSync(path.join(root, 'release.json'), JSON.stringify(manifest));
    assert.equal(readReleaseManifest(root), null);
    assert.equal(readBuildIdentity(root).commit, null);
  });

  it('attributes clean source repositories independently and rejects staged, unstaged and untracked changes', async (t) => {
    let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-source-identity-'));
    t.after(() => fs.rmSync(root, {
      recursive: true,
      force: true,
    }));
    let pool = path.join(root, 'packages', 'agent-pool-mcp');
    let git = (dir, args) => execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    let init = (dir, version) => {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, ['init', '-q']);
      git(dir, ['config', 'user.email', 'test@example.com']);
      git(dir, ['config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
      git(dir, ['add', '.']);
      git(dir, ['commit', '-qm', 'initial']);
      return git(dir, ['rev-parse', 'HEAD']);
    };
    let portalCommit = init(root, '1.0.0');
    fs.writeFileSync(path.join(root, '.gitignore'), 'packages/\n');
    fs.writeFileSync(path.join(root, 'index.js'), 'export default 1;');
    git(root, ['add', '.gitignore', 'index.js']);
    git(root, ['commit', '-qm', 'ignore independent checkout']);
    portalCommit = git(root, ['rev-parse', 'HEAD']);
    let poolCommit = init(pool, '1.7.3');
    let manifest = () => buildLocalReleaseManifest(root, ['agent-pool-mcp']);
    let identity = () => readBuildIdentity(root);
    assert.equal(identity().commit, portalCommit);
    assert.equal(identity().agentPool.commit, poolCommit);
    assert.equal(manifest().commit, portalCommit);
    assert.equal(manifest().packages['agent-pool-mcp'].commit, poolCommit);
    let launch = {
      command: process.execPath,
      args: ['packages/agent-pool-mcp/index.js'],
      bundled: true,
    };
    let linked = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-linked-identity-'));
    t.after(() => fs.rmSync(linked, {
      recursive: true,
      force: true,
    }));
    git(root, ['worktree', 'add', '--detach', linked, portalCommit]);
    git(pool, ['worktree', 'add', '--detach', path.join(linked, 'packages', 'agent-pool-mcp'), poolCommit]);
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\nrelease.json\n');
    let releaseFile = path.join(linked, 'release.json');
    let recorded = {
      version: '1.0.0',
      commit: portalCommit,
      packages: {
        'agent-pool-mcp': {
          version: '1.7.3',
          commit: poolCommit,
        },
      },
    };
    fs.writeFileSync(releaseFile, JSON.stringify(recorded));
    assert.equal(readBuildIdentity(linked).commit, portalCommit);
    assert.equal(describeServerRuntime('agent-pool', launch, { portalRoot: linked }).revision, poolCommit);
    fs.writeFileSync(releaseFile, JSON.stringify({
      ...recorded,
      packages: {
        'agent-pool-mcp': {
          version: '1.7.3',
          commit: 'b'.repeat(40),
        },
      },
    }));
    assert.equal(readBuildIdentity(linked).commit, portalCommit);
    assert.equal(readBuildIdentity(linked).agentPool.commit, null);
    fs.writeFileSync(releaseFile, JSON.stringify({
      ...recorded,
      commit: 'a'.repeat(40),
      packages: {
        'agent-pool-mcp': {
          version: '1.7.3',
          commit: 'b'.repeat(40),
        },
      },
    }));
    let conflicting = readBuildIdentity(linked);
    assert.equal(conflicting.commit, null);
    assert.equal(conflicting.agentPool.commit, null);
    let runtime = describeServerRuntime('agent-pool', launch, { portalRoot: linked });
    assert.equal(runtime.revision, null);
    let proxy = {
      servers: new Map([['agent-pool', {
        process: {},
        launchInfo: runtime,
      }]]),
      getHealthStatus: () => ({}),
    };
    let routes = createCoreRoutes({ proxyManager: proxy });
    let health = await callRoute(routes, 'GET /api/health');
    assert.equal(health.runtime.agentPool.commit, null);
    let owner = {
      ...identity(),
      generation: 1,
      activationId: null,
      process: {
        pid: process.pid,
        startedAt: 1,
        name: 'test',
      },
    };
    assert.equal(recoveryRefusal(owner, owner, true), null);
    assert.equal(recoveryRefusal(owner, owner, false).reason, 'previous_runtime_unrecoverable');

    fs.writeFileSync(path.join(root, 'source.js'), 'export default 1;');
    assert.equal(recoveryRefusal(owner, owner, true).reason, 'previous_runtime_unrecoverable');
    assert.equal(identity().commit, null);
    assert.equal(identity().agentPool.commit, poolCommit);
    assert.equal(manifest().commit, null);
    assert.equal(manifest().packages['agent-pool-mcp'].commit, poolCommit);
    fs.writeFileSync(path.join(root, 'release.json'), JSON.stringify(manifest()));
    assert.equal(readReleaseManifest(root), null);
    assert.equal(identity().commit, null);
    assert.equal(identity().agentPool.commit, poolCommit);
    fs.unlinkSync(path.join(root, 'release.json'));
    git(root, ['add', 'source.js']);
    assert.equal(identity().commit, null);
    git(root, ['commit', '-qm', 'source']);

    fs.writeFileSync(path.join(pool, 'package.json'), JSON.stringify({ version: '1.7.4' }));
    assert.equal(identity().commit, git(root, ['rev-parse', 'HEAD']));
    assert.deepEqual(identity().agentPool, {
      version: '1.7.4',
      commit: null,
    });
    assert.equal(manifest().packages['agent-pool-mcp'].commit, null);
    git(pool, ['add', 'package.json']);
    assert.equal(identity().agentPool.commit, null);
    git(pool, ['commit', '-qm', 'pool update']);
    assert.equal(identity().agentPool.commit, git(pool, ['rev-parse', 'HEAD']));
    fs.writeFileSync(path.join(pool, 'extra.js'), 'export default 1;');
    assert.equal(identity().agentPool.commit, null);
    assert.equal(manifest().packages['agent-pool-mcp'].commit, null);
  });
});
