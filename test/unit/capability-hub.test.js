// Capability grants end to end inside the Portal: the intake resolves the explicit role grant beside role,
// skills and context, narrowed by the workflow step; Agent Pool's secret store binds it; the hub's capability
// door lists what was requested, granted and denied (source, reason, resource, isolation), invokes only what
// the grant holds and refuses, before dispatch and with a recorded reason, a caller without a grant, an
// ungranted capability, a claimed grant argument and a resource outside the grant. A delegated chat never
// receives more than its delegating chat. Requests: an agent proposes, a higher authority or a person decides,
// never the requesting task. Mock resources only; host metrics are injected; no CLI, model or network is used.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getStateGraph } from '../../src/node/state-graph.js';
import { Readable } from 'node:stream';

import { callerRoute } from '../../src/node/google-workspace/agent-scope.js';
import { AGENT_ROUTE_META } from '../../src/node/google-workspace/agent-servers.js';
import { createCapabilityHubServer } from '../../src/node/resource-policy/capability-hub.js';
import { createCapabilityRoutes } from '../../src/node/server/routes/capability-routes.js';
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
  roleGrants: {
    illustrator: {
      grant: [
        'image.generate',
        'vision.analyze',
      ],
    },
    writer: {
      grant: [
        'vision.analyze',
      ],
    },
    'art-director': {
      decide: [
        'image.generate',
      ],
    },
  },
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
    paths: async () => [],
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

  async function intake({ role = 'illustrator', chat = null, request = { workflowId: 'storyboard', stepId: 'frames' }, taskId = `T-${role}` } = {}) {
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
      taskId,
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

  it('resolves the role grant at intake, narrowed by the step, and lists requested, granted and denied through the hub', async () => {
    let { args, preparation, route } = await intake();
    assert.equal(args.capability_request, undefined);
    assert.deepEqual(Object.keys(args.access_scope.capabilities.capabilities), [
      'image.generate',
    ], 'the step names image.generate, so the role grant narrows to it');
    assert.equal(preparation.scope.capabilities.fingerprint, preparation.capabilityGrant.fingerprint);
    let listed = await call('capability_list', {}, route);
    assert.equal(listed.verified, true);
    assert.equal(listed.taskId, 'T-illustrator');
    assert.deepEqual(listed.requested, [
      'image.generate',
    ]);
    let [generate] = listed.capabilities;
    assert.equal(generate.name, 'image.generate');
    assert.equal(generate.source, 'role');
    assert.equal(generate.resource, 'mock-image');
    assert.deepEqual(generate.resources, [
      'mock-image',
    ]);
    assert.equal(generate.isolation.profile, 'light-test');
    assert.equal(generate.isolation.effective, generate.isolation.required);

    let writer = await intake({ role: 'writer' });
    let writerList = await call('capability_list', {}, writer.route);
    assert.deepEqual(writerList.capabilities, [], 'naming image.generate in the step does not authorize the writer');
    assert.deepEqual(writerList.denied.map(item => [
      item.capability,
      item.code,
      item.source,
    ]), [
      [
        'image.generate',
        'not_role_granted',
        'step',
      ],
    ]);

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
      request: {},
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
      request: {},
    });
    let grant = args.access_scope.capabilities;
    assert.deepEqual(Object.keys(grant.capabilities), [
      'vision.analyze',
    ]);
    assert.equal(grant.parentFingerprint, preparation.capabilityGrant.fingerprint);
    assert.match(grant.denied.find(item => item.capability === 'image.generate').message, /delegating task holds no grant/);
  });

  it('takes a request from the agent and a decision from a higher authority or a person, never from the requesting task', async () => {
    let writer = await intake({
      role: 'writer',
      request: {},
    });
    let director = await intake({
      role: 'art-director',
      request: {},
    });
    let illustrator = await intake({
      request: {},
    });
    let atStep = await call('capability_request', {
      capability: 'image.generate',
      kind: 'approval',
      reason: 'one plate',
    }, (await intake({
      role: 'writer',
      taskId: 'T-writer-step',
    })).route);
    let proposed = await call('capability_request', {
      capability: 'image.generate',
      kind: 'approval',
      reason: 'a storyboard plate for the script',
    }, writer.route);
    assert.equal(proposed.ok, true);
    let id = proposed.request.id;
    let decide = (route, requestId = id) => call('capability_decide', {
      request_id: requestId,
      decision: 'approve',
    }, route);
    assert.equal((await decide(writer.route)).code, 'self_approval');
    assert.equal((await decide(illustrator.route)).code, 'no_decide_authority');
    assert.equal((await decide(director.route, atStep.request.id)).code, 'outside_limits', 'the step allows only the illustrator');
    let decideRows = [...Object.values(getStateGraph().get('workflowTransitions') || {})]
      .map(event => event?.records?.[0] ?? event?.sideEffects?.[0])
      .filter(row => row?.action === 'capability.decide');
    assert.deepEqual(decideRows.map(row => [row.result, row.reason]), [
      ['refused', 'self_approval'],
      ['refused', 'no_decide_authority'],
      ['refused', 'outside_limits'],
    ]);
    assert.ok(decideRows.every(row => row.target.startsWith('request:') && !('note' in row)));

    let marker = 'LEAK-MARKER-4471';
    let hostile = await call('capability_decide', {
      request_id: `${marker} ${'x'.repeat(300)}`,
      decision: `${marker} approve`,
    }, writer.route);
    assert.equal(hostile.ok, false);
    let hostileRows = [...Object.values(getStateGraph().get('workflowTransitions') || {})]
      .map(event => event?.records?.[0] ?? event?.sideEffects?.[0])
      .filter(row => row?.action === 'capability.decide' && String(row.target).includes('invalid'));
    assert.ok(hostileRows.length >= 1);
    assert.equal(JSON.stringify(getStateGraph().get('workflowTransitions') || {}).includes(marker), false);

    let routes = createCapabilityRoutes({
      ledgerDir: () => operations.dir,
    });
    let post = async (body, headers = {}, remoteAddress = '127.0.0.1') => {
      let req = Object.assign(Readable.from([JSON.stringify(body)]), {
        url: '/api/capabilities/requests/decide',
        headers,
        socket: {
          remoteAddress,
        },
      });
      let res = {
        status: 0,
        body: null,
        writeHead(status) {
          this.status = status;
        },
        setHeader() {},
        end(text) {
          this.body = JSON.parse(text);
        },
      };
      await routes['POST /api/capabilities/requests/decide'](req, res);
      return res;
    };
    assert.equal((await post({
      id,
      decision: 'approve',
      decidedBy: 'Reviewer',
    }, {}, '192.0.2.10')).status, 403, 'a remote caller without a session may not decide');

    let approved = await decide(director.route);
    assert.equal(approved.ok, true);
    assert.equal(approved.request.decision.by.role, 'art-director');
    let listed = await call('capability_list', {}, writer.route);
    assert.equal(listed.capabilities.find(item => item.name === 'image.generate').source, `approval:${id}`);
    let outcome = await call('capability_invoke', {
      capability: 'image.generate',
      input: {
        prompt: 'plate',
      },
    }, writer.route);
    assert.equal(outcome.state, 'succeeded', JSON.stringify(outcome.error));

    let human = await post({
      id: atStep.request.id,
      decision: 'reject',
      decidedBy: 'Reviewer',
    });
    assert.equal(human.status, 200);
    assert.equal(human.body.request.decision.by.name, 'Reviewer');
    assert.equal(listed.requests[0].refusals.length, 2, 'refused attempts stay in the request');
  });
});
