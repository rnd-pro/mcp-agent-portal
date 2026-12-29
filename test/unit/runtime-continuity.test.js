import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  claimGeneration,
} from '../../src/node/runtime-continuity/generation.js';
import { createRuntimeDrain } from '../../src/node/runtime-continuity/drain.js';
import { admissionHold } from '../../src/node/runtime-continuity/admission-hold.js';
import { createRuntimeActivation } from '../../src/node/runtime-continuity/activation.js';
import { listActivations } from '../../src/node/runtime-continuity/activation-record.js';
import {
  resolveAgentPoolIdentity,
} from '../../src/node/runtime-continuity/runtime-continuity.js';
import { describeServerRuntime } from '../../src/node/proxy/bundled-servers.js';
import { createCoreRoutes } from '../../src/node/server/routes/core-routes.js';
import { createRuntimeContinuityRoutes } from '../../src/node/server/routes/runtime-continuity-routes.js';
import { buildLocalReleaseManifest, copyProduction } from '../../desktop/scripts/stage-portal.mjs';
import { derivePrincipal, evaluateIntent } from '../../src/node/server/principal.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

// Runtime continuity (M1-M3, M7): a restarted backend tells a finished, live or suspended run from a lost one,
// a drain stops intake and parks running tasks at their checkpoint, and only the owner activates a release.

const CURRENT_SHA = 'a'.repeat(40);
const CANDIDATE_SHA = 'b'.repeat(40);

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
  });
  fs.writeFileSync(file, JSON.stringify(value));
}

function poolText(value) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(value),
      },
    ],
  };
}

async function callRoute(routes, routeKey) {
  let body;
  await routes[routeKey]({}, {
    writeHead() {},
    end(chunk) { body = JSON.parse(chunk); },
  });
  return body;
}

describe('runtime continuity', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-continuity-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('drains: holds admission and intake, parks running tasks at their checkpoint and reports the counts', async () => {
    let harness = createBoardHarness();
    try {
      harness.sg.commit([
        {
          op: 'set',
          path: 'tasks/t1',
          value: {
            status: 'running',
            sessionId: 's1',
          },
        },
        {
          op: 'set',
          path: 'tasks/t2',
          value: {
            status: 'running',
            sessionId: 's2',
          },
        },
      ], 'test');
      let intake = [];
      let calls = [];
      let drain = createRuntimeDrain({
        stateGraph: harness.sg,
        pollMs: 5,
        intake: {
          pause: reason => intake.push(['pause', reason]),
          resume: () => intake.push(['resume']),
        },
        // The agent stops at its next tool call: the task ends with its suspension, the session kept.
        callPool: async (name, args) => {
          calls.push([name, args.task_id]);
          setTimeout(() => harness.sg.merge(`tasks/${args.task_id}`, {
            status: 'done',
            suspended: {
              at: Date.now(),
              reason: args.reason,
            },
          }), 20);
          return poolText({
            requested: true,
          });
        },
      });
      let draining = drain.drain({
        drainId: 'd1',
        reason: 'test handover',
        deadlineMs: 5_000,
      });
      assert.equal(admissionHold()?.drainId, 'd1', 'admission is held while the drain runs');
      harness.readyCard('c1');
      let admitted = await harness.service.drainWorkflowQueue(harness.service.ensureBoard().id, {});
      assert.equal(admitted.reason, 'runtime_drain', 'no new run starts during the drain');
      let record = await draining;
      assert.equal(record.outcome, 'drained');
      assert.deepEqual([record.counts.tasks, record.counts.suspendRequested, record.counts.suspended, record.counts.unsettled], [2, 2, 2, 0]);
      assert.deepEqual(calls.map(([name]) => name), ['suspend_task', 'suspend_task']);
      assert.equal(harness.sg.get('runtimeContinuity/drains/d1').outcome, 'drained', 'the drain is recorded durably');
      assert.deepEqual(intake.map(([kind]) => kind), ['pause']);
      await drain.release();
      assert.equal(admissionHold(), null);
      assert.deepEqual(intake.map(([kind]) => kind), ['pause', 'resume']);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('reports a task that misses the drain deadline as unsettled and kills nothing', async () => {
    let harness = createBoardHarness();
    try {
      harness.sg.commit([
        {
          op: 'set',
          path: 'tasks/slow',
          value: {
            status: 'running',
          },
        },
        { op: 'set', path: 'workflowRuns/slow', value: { id: 'slow', cardId: 'task', status: 'running', taskIds: ['slow'] } },
      ], 'test');
      let drain = createRuntimeDrain({
        stateGraph: harness.sg,
        pollMs: 5,
        callPool: async () => poolText({
          requested: true,
        }),
      });
      let record = await drain.drain({
        drainId: 'd2',
        reason: 'test',
        deadlineMs: 40,
      });
      assert.equal(record.outcome, 'deadline');
      assert.deepEqual(record.taskIds.unsettled, ['slow']);
      assert.equal(harness.sg.get('tasks/slow').status, 'running');
      assert.equal(harness.sg.get('workflowRuns/slow').suspension.drainId, 'd2');
      await drain.release();
      await drain.drain({ drainId: 'd3', reason: 'later request', deadlineMs: 40 });
      assert.equal(harness.sg.get('workflowRuns/slow').suspension.drainId, 'd3', 'a new drain replaces its own expired request');
      await drain.release();
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  describe('owner activation of a staged release', () => {
    let harness;
    let activation;
    let spawned;
    let drains;
    let stateDir;

    beforeEach(() => {
      stateDir = path.join(tmpDir, 'state');
      let releaseDir = path.join(tmpDir, 'release-b');
      writeJson(path.join(releaseDir, 'release.json'), {
        commit: CANDIDATE_SHA,
        version: '0.0.0-test',
        stateSchema: 1,
      });
      writeJson(path.join(releaseDir, 'src', 'node', 'server', 'backend.js'), {});
      claimGeneration({
        stateDir,
        identity: {
          commit: CURRENT_SHA,
          version: '0.0.0-test',
          stateSchema: 1,
          releaseDir: tmpDir,
        },
      });
      spawned = [];
      drains = [];
      harness = createBoardHarness({
        runtimeActivation: () => activation,
      });
      activation = createRuntimeActivation({
        stateDir,
        stateGraph: harness.sg,
        drain: {
          async drain(args) {
            drains.push(args.drainId);
            return {
              outcome: 'drained',
              startedAt: 0,
              settledAt: 1,
              counts: {},
              taskIds: {
                unsettled: [],
              },
            };
          },
          async release() {},
        },
        identity: () => ({
          commit: CURRENT_SHA,
          generation: 1,
          releaseDir: tmpDir,
          process: null,
        }),
        projectRoot: tmpDir,
        getPort: () => 49139,
        spawnActivator: id => spawned.push(id),
      });
      harness.readyCard('rel', {
        metadata: {
          runtimeCandidate: {
            commit: CANDIDATE_SHA,
            releaseDir,
          },
        },
      });
    });

    afterEach(async () => {
      await harness.close();
      harness.remove();
    });

    let controls = () => harness.service.ownerControls;
    let version = () => harness.service.getCard('rel').version;
    let apply = (params, extra = {}, context = {}) => controls().apply({
      cardId: 'rel',
      action: 'activate_runtime',
      commandId: extra.commandId ?? `activate-${Math.random()}`,
      expectedVersion: extra.expectedVersion ?? version(),
      params,
    }, context);

    it('starts once for the owner, bound to the candidate, the snapshot and the card revision', async () => {
      let preview = await controls().preview({
        cardId: 'rel',
        action: 'activate_runtime',
        params: {},
      }, {});
      assert.equal(preview.available, true);
      assert.equal(preview.snapshotId, `snap-g1-${CANDIDATE_SHA.slice(0, 12)}-v${version()}`);
      let params = {
        candidateSha: CANDIDATE_SHA,
        snapshotId: preview.snapshotId,
      };

      let stale = await apply(params, {
        expectedVersion: version() - 1,
      });
      assert.equal(stale.status, 'stale');
      let changed = await apply({
        ...params,
        candidateSha: 'c'.repeat(40),
      });
      assert.equal(changed.reason, 'candidate_changed');
      let staleSnapshot = await apply({
        ...params,
        snapshotId: 'snap-g1-old',
      });
      assert.deepEqual([staleSnapshot.ok, staleSnapshot.status], [false, 'stale_snapshot']);
      assert.equal(listActivations(stateDir).length, 0, 'a refused command records nothing');

      let started = await apply(params, {
        commandId: 'owner-click',
      });
      assert.equal(started.status, 'activation_started');
      let repeated = await apply(params, {
        commandId: 'owner-click',
      });
      assert.equal(repeated.status, 'duplicate', 'a repeated click applies once');
      let second = await apply(params);
      assert.match(second.reason, /^(activation_in_progress|already_requested)$/);
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(listActivations(stateDir).length, 1);
      assert.equal(drains.length, 1);
      assert.deepEqual(spawned, [started.detail], 'one activator for the one activation');
      let record = listActivations(stateDir)[0];
      assert.deepEqual([record.phase, record.candidate.commit, record.snapshotId, record.cardVersion], ['drained', CANDIDATE_SHA, params.snapshotId, version()]);
    });

    it('never activates for an agent, an MCP client or the tracker queue', async () => {
      let agent = derivePrincipal({
        channel: 'mcp',
        verifiedSlug: 'code-reviewer',
      });
      let refused = await apply({
        candidateSha: CANDIDATE_SHA,
      }, {}, {
        principal: agent,
      });
      assert.equal(refused.ok, false);
      assert.equal(refused.reason, 'not_permitted');
      for (let channel of ['mcp', 'daemon']) {
        assert.equal(evaluateIntent({
          type: 'runtime.activate',
        }, derivePrincipal({
          channel,
        })).ok, false, `${channel} cannot activate`);
      }
      assert.equal(evaluateIntent({
        type: 'runtime.activate',
      }, derivePrincipal({
        channel: 'loopback',
      })).ok, true, 'the person at the machine can');
      harness.sg.merge('workflowCards/rel', {
        columnId: 'done',
      });
      assert.equal(listActivations(stateDir).length, 0, 'a status change alone starts nothing');
      assert.deepEqual(spawned, []);
    });
  });
});

describe('runtime delivery identity', () => {
  it('separates running bundled identity from stopped and configured servers', async () => {
    let launch = {
      command: 'npx',
      args: ['-y', 'agent-pool-mcp'],
      bundled: false,
    };
    assert.deepEqual(describeServerRuntime('agent-pool', launch), {
      source: 'configured',
      version: null,
      revision: null,
      command: 'npx -y agent-pool-mcp',
    });
    let server = {
      command: 'npx',
      args: launch.args,
      launchInfo: {
        source: 'bundled',
        version: '1.7.3',
        revision: '4'.repeat(40),
      },
      process: {},
    };
    let proxy = {
      servers: new Map([['agent-pool', server]]),
      getHealthStatus() {
        return { 'agent-pool': { status: server.process ? 'healthy' : 'stopped' } };
      },
    };
    assert.deepEqual(resolveAgentPoolIdentity(proxy), {
      source: 'bundled',
      version: '1.7.3',
      commit: '4'.repeat(40),
    });
    let coreRoutes = createCoreRoutes({
      proxyManager: proxy,
      readConfig: () => ({}),
      networkAccess: {},
    });
    assert.equal((await callRoute(coreRoutes, 'GET /api/health')).runtime.agentPool.commit, '4'.repeat(40));
    server.process = null;
    assert.deepEqual(resolveAgentPoolIdentity(proxy), {
      source: 'bundled',
      version: null,
      commit: null,
    });
    server.launchInfo = {
      source: 'bundled',
      version: '1.7.4',
      revision: '5'.repeat(40),
    };
    server.process = {};
    assert.equal(resolveAgentPoolIdentity(proxy).commit, '5'.repeat(40));
    server.launchInfo = { source: 'configured' };
    server.process = {};
    assert.deepEqual(resolveAgentPoolIdentity(proxy), {
      source: 'configured',
      version: null,
      commit: null,
    });
    assert.equal((await callRoute(coreRoutes, 'GET /api/health')).runtime.agentPool.source, 'configured');
    server.isRemote = true;
    assert.equal(resolveAgentPoolIdentity(proxy).source, 'configured');
    server.isRemote = false;
    delete server.launchInfo;
    server.process = null;
    assert.equal(resolveAgentPoolIdentity(proxy, { AGENT_PORTAL_BUNDLED_SERVERS: '0' }).source, 'configured');
    assert.deepEqual(resolveAgentPoolIdentity(proxy, { AGENT_PORTAL_BUNDLED_SERVERS: '1' }), {
      source: 'bundled',
      version: null,
      commit: null,
    });
    proxy.servers.clear();
    assert.deepEqual(resolveAgentPoolIdentity(proxy), {
      source: null,
      version: null,
      commit: null,
    });

    let health = await callRoute(coreRoutes, 'GET /api/health');
    assert.equal(health.runtime.agentPool.source, null);
    let continuity = await callRoute(createRuntimeContinuityRoutes(), 'GET /api/runtime/continuity');
    assert.equal('releaseDir' in continuity.identity, false);
    let desktop = await callRoute(createRuntimeContinuityRoutes(), 'GET /api/runtime/continuity/desktop');
    assert.equal('releaseDir' in desktop.identity, false);
  });

  it('does not walk up to parent .git when staging a local package without its own .git', () => {
    let repo = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-stage-git-guard-'));
    try {
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
        name: 'mcp-agent-portal',
        version: '1.0.0-alpha.9',
      }));
      let poolDir = path.join(repo, 'packages', 'agent-pool-mcp');
      fs.mkdirSync(poolDir, { recursive: true });
      fs.writeFileSync(path.join(poolDir, 'package.json'), JSON.stringify({
        name: 'agent-pool-mcp',
        version: '1.7.3',
      }));
      execFileSync('git', ['-C', repo, 'init', '-q']);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
      execFileSync('git', ['-C', repo, 'add', '.']);
      execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
      let portalHead = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      let manifest = buildLocalReleaseManifest(repo, ['agent-pool-mcp']);
      assert.equal(manifest.commit, portalHead);
      assert.equal(manifest.version, '1.0.0-alpha.9');
      assert.deepEqual(manifest.packages['agent-pool-mcp'], {
        version: '1.7.3',
        commit: null,
      });

      fs.mkdirSync(path.join(repo, 'node_modules', 'prod-dep'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'node_modules', 'dev-dep'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'node_modules', 'prod-dep', 'index.js'), 'export default 1;\n');
      fs.writeFileSync(path.join(repo, 'node_modules', 'dev-dep', 'index.js'), 'export default 2;\n');
      fs.writeFileSync(path.join(repo, 'node_modules', '.env'), 'SECRET=1\n');
      fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({
        packages: {
          'node_modules/prod-dep': {},
          'node_modules/dev-dep': { dev: true },
        },
      }));

      let localDest = path.join(repo, 'staged-local');
      copyProduction(repo, 'node_modules', localDest, null, repo);
      assert.equal(fs.existsSync(path.join(localDest, 'prod-dep', 'index.js')), true);
      assert.equal(fs.existsSync(path.join(localDest, 'dev-dep')), false);

      let candidateDest = path.join(repo, 'staged-candidate');
      copyProduction(repo, 'node_modules', candidateDest, {
        version: '1.0.0-alpha.9',
        commit: portalHead,
      }, repo);
      assert.equal(fs.existsSync(path.join(candidateDest, 'prod-dep', 'index.js')), true);
      assert.equal(fs.existsSync(path.join(candidateDest, 'dev-dep')), false);
      assert.equal(fs.existsSync(path.join(candidateDest, '.env')), false);
    } finally {
      fs.rmSync(repo, {
        recursive: true,
        force: true,
      });
    }
  });
});
