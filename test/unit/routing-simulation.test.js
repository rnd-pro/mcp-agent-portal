// The routing preview explains a verdict from data the Portal already computed and must never start a run or call a
// model or provider: its requests are the read endpoints and the two no-call preview endpoints.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  capabilitySimulation,
  queueReadiness,
  stageSimulation,
} from '../../web/panels/GroupManager/routing-simulation.js';
import { sectionOf, unsavedSections } from '../../web/panels/GroupManager/resource-sections.js';
import { matchSettings } from '../../web/panels/SettingsPanel/settings-nav.js';

const ROOT = path.resolve(import.meta.dirname, '../..');

/**
 * @param {string} key
 * @param {Record<string, unknown>} [params]
 */
function t(key, params = {}) {
  return params && Object.keys(params).length ? `${key} ${JSON.stringify(params)}` : key;
}

function hostSample() {
  return {
    capacity: {
      free: {
        cpu: 1,
        ramMb: 2048,
      },
      laneFree: {
        cpu: 1,
      },
      exclusiveHeld: {
        browser: 'lease-1',
      },
    },
    policy: {
      profiles: {
        light: {
          cpu: 1,
          light: true,
        },
        heavy: {
          cpu: 4,
          ramMb: 1024,
        },
        browser: {
          cpu: 1,
          exclusive: [
            'browser',
          ],
        },
      },
      agentAdmission: 'queue',
    },
    waiting: [
      {
        profile: 'browser',
      },
    ],
    agents: {
      waiters: 0,
    },
    history: [
      {
        exitReason: 'refused_isolation',
        isolation: {
          required: 'sandbox',
          detail: 'no sandbox backend',
        },
      },
    ],
  };
}

describe('routing simulation', () => {
  it('judges queue readiness from free capacity, exclusive keys and waiting operations', () => {
    let host = hostSample();
    assert.equal(queueReadiness('light', host, t).variant, 'success');
    let heavy = queueReadiness('heavy', host, t);
    assert.equal(heavy.variant, 'warning');
    assert.match(heavy.text, /simulator\.reason\.cpu/);
    assert.doesNotMatch(heavy.text, /ramMb/);
    let browser = queueReadiness('browser', host, t);
    assert.match(browser.text, /simulator\.reason\.exclusive/);
    assert.match(browser.text, /simulator\.reason\.ahead/);
    assert.equal(queueReadiness(null, host, t).text, 'simulator.queueNoProfile');
    assert.equal(queueReadiness('light', null, t).text, 'simulator.queueUnknown');
  });

  it('explains a refused agent stage with its refusal and the layers of its values', () => {
    let simulation = stageSimulation({
      allowed: false,
      model: 'model-a',
      provider: 'provider-a',
      tier: 'premium',
      maxTier: 'standard',
      approvalMode: 'plan',
      readOnly: true,
      refusal: {
        reason: 'tier_above_ceiling',
        message: 'premium is above the ceiling',
      },
      sources: {
        tier: 'project',
      },
    }, hostSample(), t);
    assert.equal(simulation.allowed, false);
    assert.deepEqual(simulation.fields.map((field) => field.key), [
      'resource',
      'cost',
      'isolation',
      'permission',
      'queue',
    ]);
    assert.equal(simulation.fields[3].variant, 'error');
    assert.equal(simulation.explanations[0], 'premium is above the ceiling');
    assert.ok(simulation.explanations.some((line) => line.includes('"tier":"project"')));
  });

  it('shows the isolation mode of a capability resource and a host that refuses it', () => {
    let simulation = capabilitySimulation({
      allowed: false,
      resource: 'sandboxed-tool',
      kind: 'local',
      cost: 'free',
      effect: 'read',
      refusal: {
        code: 'permission_denied',
        message: 'role not allowed',
      },
      ceilings: {
        roles: [
          'reviewer',
        ],
      },
      candidates: [
        {
          resource: 'other-tool',
          accepted: false,
          reasons: [
            'not installed',
          ],
        },
      ],
    }, [
      {
        id: 'sandboxed-tool',
        operationProfile: 'light',
      },
    ], {
      light: {
        isolation: 'sandbox',
      },
    }, hostSample(), t);
    let fields = Object.fromEntries(simulation.fields.map((field) => [field.key, field]));
    assert.equal(simulation.allowed, false);
    assert.equal(fields.permission.variant, 'error');
    assert.equal(fields.isolation.variant, 'warning');
    assert.match(fields.isolation.text, /isolationView\.mode\.sandbox/);
    assert.equal(fields.queue.variant, 'success');
    assert.ok(simulation.explanations.includes('role not allowed'));
    assert.ok(simulation.explanations.includes('other-tool: not installed'));
    assert.ok(simulation.explanations.some((line) => line.includes('no sandbox backend')));
  });

  it('requests only read and no-call preview endpoints', () => {
    let sources = [
      'web/panels/GroupManager/RoutingSimulator.js',
      'web/panels/GroupManager/host-facts.js',
      'web/panels/GroupManager/IsolationView.js',
    ].map((relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8')).join('\n');
    let endpoints = [...sources.matchAll(/'(\/api\/[^']+)'/g)].map((match) => match[1]).sort();
    assert.deepEqual([...new Set(endpoints)], [
      '/api/runtime/host',
      '/api/settings/capabilities',
      '/api/settings/capabilities/preview',
      '/api/settings/host-resources',
      '/api/settings/resource-policy',
      '/api/settings/resource-policy/preview',
    ]);
    assert.doesNotMatch(sources, /mcpCall|mcp-call/);
  });
});

describe('resource and settings navigation', () => {
  it('opens Routing for the policy links and Groups for an unknown view', () => {
    assert.equal(sectionOf('policy'), 'routing');
    assert.equal(sectionOf('isolation'), 'isolation');
    assert.equal(sectionOf(null), 'groups');
    assert.equal(sectionOf('unknown'), 'groups');
  });

  it('marks the sections of each editor with unsaved edits', () => {
    assert.deepEqual(unsavedSections({
      policy: true,
    }), [
      'models',
      'routing',
      'roles',
    ]);
    assert.deepEqual(unsavedSections({
      capabilities: true,
      operations: true,
    }), [
      'capabilities',
      'operations',
    ]);
  });

  it('keeps settings entries that contain every search word in their text or category', () => {
    let entries = [
      {
        category: 'security',
        text: 'Network Access LAN mode',
      },
      {
        category: 'voice',
        text: 'Voice Speech recognition',
      },
    ];
    let label = (category) => ({
      security: 'Security',
      voice: 'Voice',
    })[category];
    assert.deepEqual(matchSettings(entries, 'lan', label), [
      true,
      false,
    ]);
    assert.deepEqual(matchSettings(entries, 'security  NETWORK', label), [
      true,
      false,
    ]);
    assert.deepEqual(matchSettings(entries, '', label), [
      true,
      true,
    ]);
  });
});
