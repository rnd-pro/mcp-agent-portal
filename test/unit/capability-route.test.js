// Workflow capability routing in the Portal (universal resources U2, without the editor card): the preview
// of effective routes with sources, pins, fallback and rejection reasons, local availability checks, the
// validated save with a revision guard, and the read-only invocation records. Settings live in the
// temporary home of the test preload; no CLI is probed (the image CLI path does not exist) and no endpoint
// is called.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createCapabilityRoutes } from '../../src/node/server/routes/capability-routes.js';
import { previewCapabilities, saveCapabilityDocument } from '../../src/node/resource-policy/capability-route.js';
import { clearAvailabilityCache } from '../../packages/agent-pool-mcp/src/capabilities/availability.js';
import { recordsDir, writeRecord } from '../../packages/agent-pool-mcp/src/capabilities/records.js';
import { portalConfigPath } from '../../src/node/ops/portal-paths.js';

function documentFixture() {
  return {
    costCeiling: 'subscription',
    credentials: {
      openrouter: 'keychain:agent-pool.media.openrouter',
    },
    resources: {
      'image-cli': {
        capabilities: [
          'image.generate',
          'image.edit',
        ],
        kind: 'cli',
        adapter: 'codex-image-cli',
        provider: 'codex',
        model: 'gpt-6-luna',
        cost: 'subscription',
        auth: {
          mode: 'subscription',
        },
        options: {
          binary: '/nonexistent/image-cli',
        },
      },
      'mock-image': {
        capabilities: [
          'image.generate',
          'image.edit',
        ],
        kind: 'mock',
        adapter: 'mock',
        model: 'mock-1',
        cost: 'free',
      },
      'mock-tts': {
        capabilities: [
          'speech.synthesize',
        ],
        kind: 'mock',
        adapter: 'mock',
        cost: 'free',
        enabled: false,
      },
      'paid-tts': {
        capabilities: [
          'speech.synthesize',
        ],
        kind: 'api',
        adapter: 'openrouter-speech',
        provider: 'openrouter',
        model: 'tts-model',
        cost: 'paid',
        credential: 'openrouter',
        options: {
          baseUrl: 'https://openrouter.ai/api/v1',
        },
      },
    },
    global: {
      'image.generate': {
        resource: 'mock-image',
      },
      'image.edit': {
        resource: 'mock-image',
      },
    },
    projects: {
      demo: {
        'speech.synthesize': {
          resource: 'mock-tts',
          fallback: [
            'paid-tts',
          ],
        },
      },
    },
    workflows: {
      avatar: {
        steps: {
          'mouth-frames': {
            'image.edit': {
              pin: 'image-cli@gpt-6-luna',
            },
          },
        },
      },
    },
  };
}

async function call(routes, route, body, url = '/') {
  let req = body === undefined ? { url } : Object.assign(Readable.from([JSON.stringify(body)]), { url });
  let status = 200;
  let payload;
  await routes[route](req, {
    writeHead(code) {
      status = code;
    },
    end(text) {
      payload = JSON.parse(text);
    },
  });
  return {
    status,
    payload,
  };
}

describe('capability routing in the Portal', () => {
  let ledgerDir;
  let routes;

  before(() => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capability-ledger-'));
    routes = createCapabilityRoutes({ ledgerDir: () => ledgerDir });
  });
  after(() => {
    fs.rmSync(ledgerDir, {
      recursive: true,
      force: true,
    });
  });
  beforeEach(() => {
    fs.mkdirSync(path.dirname(portalConfigPath()), { recursive: true });
    fs.writeFileSync(portalConfigPath(), JSON.stringify({ agentPortal: {} }));
    clearAvailabilityCache();
  });

  it('previews effective routes with their sources, the pin, and the reason each candidate was rejected', async () => {
    let preview = await previewCapabilities({
      projectId: 'demo',
    }, documentFixture());
    assert.deepEqual(preview.errors, []);
    let row = (workflowId, stepId, capability) => preview.rows.find(item => item.workflowId === workflowId && item.stepId === stepId && item.capability === capability);

    let generate = row(null, null, 'image.generate');
    assert.equal(generate.allowed, true);
    assert.equal(generate.resource, 'mock-image');
    assert.equal(generate.sources.resource, 'global');
    assert.equal(generate.ceilings.maxCost, 'subscription');
    assert.equal(generate.sources.maxCost, 'installation');

    let pinned = row('avatar', 'mouth-frames', 'image.edit');
    assert.equal(pinned.allowed, false);
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.refusal.code, 'pinned_resource_unavailable');
    assert.deepEqual(pinned.candidates[0].reasons, [
      'unavailable:binary_missing',
    ]);

    let speech = row(null, null, 'speech.synthesize');
    assert.equal(speech.refusal.code, 'no_capable_resource');
    assert.deepEqual(speech.candidates.map(candidate => [
      candidate.resource,
      candidate.role,
      candidate.reasons,
    ]), [
      [
        'mock-tts',
        'primary',
        [
          'disabled',
        ],
      ],
      [
        'paid-tts',
        'fallback',
        [
          'cost_ceiling',
          'paid_not_authorized',
        ],
      ],
    ]);

    let paid = preview.resources.find(resource => resource.id === 'paid-tts');
    assert.equal(paid.paidAuthorized, false);
    assert.equal(paid.credentialRef, 'keychain:agent-pool.media.openrouter');
    assert.equal(paid.availability.reason, 'stub_only');
  });

  it('previews a draft run override and a fallback that was used', async () => {
    let document = documentFixture();
    document.projects.demo['image.generate'] = {
      resource: 'image-cli',
      fallback: [
        'mock-image',
      ],
    };
    let preview = await previewCapabilities({
      projectId: 'demo',
      targets: [
        {
          capability: 'image.generate',
        },
        {
          workflowId: 'avatar',
          stepId: 'mouth-frames',
          capability: 'image.edit',
        },
      ],
      run: {
        resource: 'mock-image',
        override: {
          approvedBy: 'owner',
          reason: 'preview of a replacement',
        },
      },
    }, document, {
      availability: {
        'image-cli': {
          available: false,
          reason: 'auth_not_subscription',
        },
        'mock-image': {
          available: true,
        },
      },
    });
    let [generate, edit] = preview.rows;
    assert.equal(generate.resource, 'mock-image');
    assert.equal(generate.sources.resource, 'run');
    assert.equal(edit.resource, 'mock-image');
    assert.equal(edit.override.replaced, 'image-cli@gpt-6-luna');
  });

  it('saves a valid policy, refuses raw credentials and a stale revision, and serves the catalog', async () => {
    let invalid = documentFixture();
    invalid.resources['paid-tts'].options.apiKey = 'not-a-reference';
    let refused = await call(routes, 'POST /api/settings/capabilities', {
      document: invalid,
    });
    assert.equal(refused.status, 400);
    assert.ok(refused.payload.errors.some(error => error.includes('apiKey: holds a credential value')));

    let loaded = await call(routes, 'GET /api/settings/capabilities');
    assert.equal(loaded.status, 200);
    assert.equal(loaded.payload.document, null);
    assert.ok(loaded.payload.catalog.capabilities.some(item => item.name === 'vision.analyze'));
    assert.deepEqual(loaded.payload.catalog.layers, [
      'global',
      'project',
      'workflow',
      'step',
      'run',
    ]);

    let saved = await call(routes, 'POST /api/settings/capabilities', {
      baseRevision: loaded.payload.revision,
      document: documentFixture(),
    });
    assert.equal(saved.status, 200);
    let stored = JSON.parse(fs.readFileSync(portalConfigPath(), 'utf8'));
    assert.equal(stored.agentPortal.capabilities.resources['mock-image'].adapter, 'mock');

    let stale = saveCapabilityDocument({
      baseRevision: loaded.payload.revision,
      document: documentFixture(),
    });
    assert.equal(stale.status, 409);

    let draft = await call(routes, 'POST /api/settings/capabilities/preview', {
      context: {
        projectId: 'demo',
      },
    });
    assert.equal(draft.status, 200);
    assert.equal(draft.payload.revision, saved.payload.revision);
  });

  it('lists invocation records read-only, by task and by id', async () => {
    let dir = recordsDir(ledgerDir);
    writeRecord(dir, {
      invocation: 'inv-test-0001',
      state: 'succeeded',
      capability: 'image.generate',
      taskId: 'T-1',
      timing: {
        requestedAt: 1,
      },
    });
    writeRecord(dir, {
      invocation: 'inv-test-0002',
      state: 'refused',
      capability: 'speech.synthesize',
      taskId: 'T-2',
      timing: {
        requestedAt: 2,
      },
    });
    let byTask = await call(routes, 'GET /api/capabilities/invocations', undefined, '/api/capabilities/invocations?task=T-1');
    assert.deepEqual(byTask.payload.records.map(record => record.invocation), [
      'inv-test-0001',
    ]);
    let one = await call(routes, 'GET /api/capabilities/invocations', undefined, '/api/capabilities/invocations?id=inv-test-0002');
    assert.equal(one.payload.record.state, 'refused');
    let missing = await call(routes, 'GET /api/capabilities/invocations', undefined, '/api/capabilities/invocations?id=inv-none-0000');
    assert.equal(missing.status, 404);
  });
});
