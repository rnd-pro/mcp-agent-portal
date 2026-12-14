// Capability grants end to end inside the Portal (universal resources M3): the intake resolves the grant
// beside role, skills and context; Agent Pool's secret store binds it; the hub's capability door lists and
// invokes only what the grant holds and refuses, before dispatch and with a recorded reason, a caller
// without a grant, an ungranted capability, a claimed grant argument and a resource outside the grant.
// A delegated chat never receives more than its delegating chat. Mock resources only; host metrics are
// injected; no CLI, model or network is used.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { callerRoute } from '../../src/node/google-workspace/agent-scope.js';
import { AGENT_ROUTE_META } from '../../src/node/google-workspace/agent-servers.js';
import { createCapabilityHubServer } from '../../src/node/resource-policy/capability-hub.js';
import { resolveVerifiedBinding } from '../../src/node/server/agent-identity-resolver.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { prepareDelegationContext, recordPreparation } from '../../src/node/team-memory/delegation-context.js';
import { artifactStore } from '../../packages/agent-pool-mcp/src/capabilities/artifacts.js';
import { adapterDispatches } from '../../packages/agent-pool-mcp/src/capabilities/invoke.js';
import { resolveCapabilityPolicy } from '../../packages/agent-pool-mcp/src/capabilities/policy.js';
import { listRecords, recordsDir } from '../../packages/agent-pool-mcp/src/capabilities/records.js';
import { injectedSignals } from '../../packages/agent-pool-mcp/src/operations/host-signals.js';
import { OperationLedger } from '../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { resolveHostResourcesPolicy } from '../../packages/agent-pool-mcp/src/operations/profiles.js';
import { taskScopeOf } from '../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { SlotLedger } from '../../packages/agent-pool-mcp/src/runner/slot-ledger.js';
import { TaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';

function mockResource(capabilities) {
  return {
    capabilities,
    kind: 'mock',
    adapter: 'mock',
    cost: 'free',
  };
}

const CAPABILITIES = {
  costCeiling: 'subscription',
  resources: {
    'mock-image': mockResource([
      'image.generate',
    ]),
    'mock-image-alt': mockResource([
      'image.generate',
    ]),
    'mock-tts': mockResource([
      'speech.synthesize',
    ]),
    'mock-vision': mockResource([
      'vision.analyze',
    ]),
  },
  global: {
    'vision.analyze': {
      resource: 'mock-vision',
    },
  },
  workflows: {
    storyboard: {
      steps: {
        frames: {
          'image.generate': {
            resource: 'mock-image',
            roles: [
              'illustrator',
            ],
          },
        },
      },
    },
  },
};

const CONFIG = {
  agentPortal: {
    capabilities: CAPABILITIES,
  },
};

const MEMORY = {
  open: () => ({
    catalog: async () => new Map(),
    metadataCatalog: async () => [],
    documentByPath: async () => null,
    resolveAgent: async () => ({
      prompt: 'You are the illustrator.',
    }),
    used: () => ({}),
    stats: () => ({
      revisionChecks: 0,
      exports: 0,
      cacheHits: 0,
      bytes: 0,
    }),
  }),
};

function meta(route) {
  return {
    [AGENT_ROUTE_META]: route,
  };
}

describe('capability grants through intake and the hub', () => {
  let dir;
  let sg;
  let store;
  let hub;
  let operations;
  let artifacts;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capability-hub-'));
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
    });
    store = new TaskSecretStore({ dir: path.join(dir, 'secrets') });
    operations = new OperationLedger({
      ledger: new SlotLedger({ dir: path.join(dir, 'ledger') }),
      readSignals: () => injectedSignals({
        cpuCount: 8,
        load1m: 0,
        totalMb: 16384,
        availableMb: 12000,
        pressureLevel: 1,
      }),
      readPolicy: () => resolveHostResourcesPolicy({
        rampMs: 0,
      }),
    });
    artifacts = artifactStore(path.join(dir, 'artifacts'));
    hub = createCapabilityHubServer({
      readPolicy: () => resolveCapabilityPolicy(CAPABILITIES),
      deps: {
        operations,
        artifacts,
        recheckMs: 50,
      },
    });
    adapterDispatches.clear();
  });
  afterEach(() => {
    sg.flush();
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  async function intake({ role = 'illustrator', chat = null, request = { workflowId: 'storyboard', stepId: 'frames' } } = {}) {
    let args = {
      agent_slug: role,
      stage: 'execute',
      prompt: 'Draw the frames',
      capability_request: request,
    };
    let { preparation } = await prepareDelegationContext(sg, args, {
      contextChatId: chat?.id ?? null,
      contextChat: chat,
      projectId: null,
      teamMemory: MEMORY,
      workspace: null,
      config: CONFIG,
    });
    // What Agent Pool's delegate_task does with the arguments: sanitize the scope and bind it to the secret.
    let { secret } = store.mint({
      taskId: `T-${role}`,
      serverAssignedSlug: role,
      scope: taskScopeOf(args.access_scope),
    });
    let binding = resolveVerifiedBinding(secret, { store });
    return {
      args,
      preparation,
      route: callerRoute({
        verifiedSlug: binding.slug,
        verifiedTaskId: binding.taskId,
        verifiedScope: binding.scope,
      }),
    };
  }

  async function call(name, args, route) {
    let result = await hub.request('tools/call', {
      name,
      arguments: args,
      _meta: meta(route),
    });
    return result.structuredContent;
  }

  it('resolves the grant at intake and lists only granted capabilities through the hub', async () => {
    let { args, preparation, route } = await intake();
    assert.equal(args.capability_request, undefined);
    assert.deepEqual(Object.keys(args.access_scope.capabilities.capabilities).sort(), [
      'image.generate',
      'vision.analyze',
    ]);
    assert.equal(preparation.scope.capabilities.fingerprint, preparation.capabilityGrant.fingerprint);
    let listed = await call('capability_list', {}, route);
    assert.equal(listed.verified, true);
    assert.equal(listed.taskId, 'T-illustrator');
    assert.deepEqual(listed.capabilities.map(item => item.name).sort(), [
      'image.generate',
      'vision.analyze',
    ]);
    assert.deepEqual(listed.capabilities.find(item => item.name === 'image.generate').resources, [
      'mock-image',
    ]);

    let writer = await intake({ role: 'writer' });
    let writerList = await call('capability_list', {}, writer.route);
    assert.deepEqual(writerList.capabilities.map(item => item.name), [
      'vision.analyze',
    ]);
    assert.equal(writerList.denied[0].capability, 'image.generate');

    let anonymous = await call('capability_list', {}, callerRoute({}));
    assert.equal(anonymous.verified, false);
    assert.deepEqual(anonymous.capabilities, []);
  });

  it('invokes a granted capability through the hub: queue, artifact, record with the grant', async () => {
    let { route } = await intake();
    let outcome = await call('capability_invoke', {
      capability: 'image.generate',
      input: {
        prompt: 'frame one',
      },
    }, route);
    assert.equal(outcome.state, 'succeeded', JSON.stringify(outcome.error));
    assert.equal(outcome.route.resource, 'mock-image');
    assert.match(outcome.artifacts[0].ref, /^art:sha256:[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(outcome.artifacts[0].path));
    let [record] = listRecords(recordsDir(operations.dir), { taskId: 'T-illustrator' });
    assert.equal(record.grant.fingerprint, route.capabilities.fingerprint);
    assert.ok(record.lease, 'admitted through an operation lease');
  });

  it('refuses before dispatch with a recorded reason: no grant, ungranted, claimed grant, resource outside the grant', async () => {
    let { route } = await intake();
    let forgedGrant = {
      ...route.capabilities,
      capabilities: {
        'speech.synthesize': {
          effect: 'write',
          resources: [
            'mock-tts',
          ],
          maxCost: 'free',
        },
      },
    };
    let refusals = [
      await call('capability_invoke', {
        capability: 'image.generate',
        input: {
          prompt: 'x',
        },
      }, callerRoute({})),
      await call('capability_invoke', {
        capability: 'speech.synthesize',
        input: {
          text: 'hello',
        },
      }, route),
      await call('capability_invoke', {
        capability: 'speech.synthesize',
        input: {
          text: 'hello',
        },
        grant: forgedGrant,
      }, route),
      await call('capability_invoke', {
        capability: 'image.generate',
        input: {
          prompt: 'x',
        },
        resource: 'mock-image-alt',
      }, route),
    ];
    assert.deepEqual(refusals.map(item => item.state), [
      'refused',
      'refused',
      'refused',
      'refused',
    ]);
    assert.deepEqual(refusals.map(item => item.error.details?.reason ?? item.error.code), [
      'no_grant',
      'not_granted',
      'forged_arguments',
      'permission_denied',
    ]);
    let records = listRecords(recordsDir(operations.dir));
    assert.equal(records.length, 4);
    assert.ok(records.every(record => record.state === 'refused' && record.dispatched === 0));
    assert.equal([...adapterDispatches.values()].reduce((sum, count) => sum + count, 0), 0);
  });

  it('narrows a delegated chat to the grant of its delegating chat', async () => {
    let parent = sg.createChat({
      name: 'parent',
      adapter: 'pool',
    }, 'test');
    let { preparation } = await intake({
      role: 'writer',
      chat: sg.getChat(parent.id),
    });
    recordPreparation(sg, parent.id, preparation);
    let child = sg.createChat({
      name: 'child',
      adapter: 'pool',
      parentChatId: parent.id,
    }, 'test');
    let { args } = await intake({
      role: 'illustrator',
      chat: sg.getChat(child.id),
    });
    let grant = args.access_scope.capabilities;
    assert.deepEqual(Object.keys(grant.capabilities), [
      'vision.analyze',
    ]);
    assert.equal(grant.parentFingerprint, preparation.capabilityGrant.fingerprint);
    assert.match(grant.denied.find(item => item.capability === 'image.generate').message, /delegating task holds no grant/);
  });
});
