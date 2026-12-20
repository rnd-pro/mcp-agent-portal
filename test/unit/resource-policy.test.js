import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveRoute } from '../../src/node/resource-policy/resolve-route.js';
import { previewPolicy, readPolicyDocument, savePolicyDocument, validatePolicyDocument } from '../../src/node/resource-policy/policy-editor.js';
import { builtInModelRouting, mergeModelRouting } from '../../packages/agent-pool-mcp/src/runner/model-routing.js';
import { resolveExecutionRoute } from '../../packages/agent-pool-mcp/src/runner/execution-route.js';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';
const CLAUDE_ONLY = {
  enabled: [
    'claude',
  ],
  default: 'claude',
  source: 'env',
};

function policy(override = {}) {
  return {
    routing: mergeModelRouting(builtInModelRouting(), override),
    providerSettings: CLAUDE_ONLY,
  };
}

function enforced(route, routing = builtInModelRouting()) {
  return resolveExecutionRoute({
    route,
  }, {
    routing,
    providerSettings: CLAUDE_ONLY,
    hardLimitMax: 1800,
  });
}

// The production settings file must never be touched: every test reads and writes a temporary one.
let tmpHome;
let previousEnv = {};

before(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-policy-'));
  for (let key of ['HOME', 'PORTAL_CONFIG_PATH', 'AGENT_PORTAL_CONFIG_DIR', 'AGENT_POOL_MODEL_ROUTING', 'AGENT_POOL_PROVIDERS']) previousEnv[key] = process.env[key];
  process.env.HOME = tmpHome;
  process.env.PORTAL_CONFIG_PATH = path.join(tmpHome, '.agent-portal', 'agent-portal.json');
  process.env.AGENT_PORTAL_CONFIG_DIR = path.join(tmpHome, '.agent-portal');
  delete process.env.AGENT_POOL_MODEL_ROUTING;
  delete process.env.AGENT_POOL_PROVIDERS;
  fs.mkdirSync(path.join(tmpHome, '.agent-portal'), { recursive: true });
});

after(() => {
  for (let [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpHome, {
    recursive: true,
    force: true,
    maxRetries: 5,
  });
});

describe('resource policy resolution: global -> project -> role -> stage -> task within ceilings', () => {
  it('routes role x stage x complexity to the economical defaults, never to Opus', () => {
    let cases = [
      [{ stage: 'orchestrate', role: 'orchestrator' }, SONNET, 'planning'],
      [{ stage: 'execute', role: 'backend-engineer', complexity: 'low' }, HAIKU, 'routine'],
      [{ stage: 'execute', role: 'backend-engineer', complexity: 'high' }, SONNET, 'architecture'],
      [{ stage: 'publish', role: 'release-manager' }, HAIKU, 'routine'],
      [{ stage: 'execute', role: 'release-manager' }, HAIKU, 'routine'],
      [{ stage: 'consult' }, SONNET, 'architecture'],
      [{ stage: 'schedule' }, HAIKU, 'routine'],
      [{}, SONNET, 'planning'],
    ];
    for (let [request, model, tier] of cases) {
      let route = resolveRoute(request, policy());
      assert.equal(route.model, model, JSON.stringify(request));
      assert.equal(route.tier, tier, JSON.stringify(request));
      assert.equal(enforced(route).ok, true, JSON.stringify(request));
    }
    let routing = builtInModelRouting();
    for (let stage of Object.keys(routing.stages)) {
      for (let complexity of ['low', 'normal', 'high']) {
        assert.notEqual(resolveRoute({ stage, complexity }, policy()).model, OPUS, `${stage}/${complexity}`);
      }
    }
  });

  it('inherits each layer and names the layer of every value', () => {
    let layered = policy({
      roles: {
        'qa-engineer': 'routine',
      },
      overrides: {
        stages: {
          publish: HAIKU,
        },
      },
      limits: {
        stages: {
          audit: {
            softSeconds: 900,
            hardSeconds: 1500,
          },
        },
      },
      projects: {
        shop: {
          stages: {
            execute: 'routine',
          },
          limits: {
            default: {
              softSeconds: 300,
              hardSeconds: 900,
            },
          },
        },
      },
    });
    let global = resolveRoute({ stage: 'execute' }, layered);
    assert.equal(global.model, SONNET);
    assert.deepEqual(global.sources, { provider: 'global', maxTier: 'global', approvalMode: 'global', limits: 'global', tier: 'global', model: 'global' });

    let project = resolveRoute({ stage: 'execute', projectId: 'shop' }, layered);
    assert.equal(project.model, HAIKU);
    assert.equal(project.sources.tier, 'project');
    assert.equal(project.sources.limits, 'project');
    assert.deepEqual(project.limits, { softSeconds: 300, hardSeconds: 900 });

    let role = resolveRoute({ stage: 'audit', role: 'qa-engineer' }, layered);
    assert.equal(role.model, HAIKU);
    assert.equal(role.sources.tier, 'role');
    assert.equal(role.sources.limits, 'stage');

    let stagePin = resolveRoute({ stage: 'publish', role: 'backend-engineer' }, layered);
    assert.equal(stagePin.model, HAIKU);
    assert.equal(stagePin.sources.model, 'stage');

    let task = resolveRoute({ stage: 'execute', projectId: 'shop', model: 'sonnet' }, layered);
    assert.equal(task.model, SONNET, 'the task layer is the most specific, aliases resolve to exact ids');
    assert.equal(task.sources.model, 'task');
    assert.equal(task.source, 'override');
  });

  it('lets a project lower the tier and tool ceilings but never raise them', () => {
    let routing = policy({
      maxTier: 'planning',
      toolCeilings: {
        stages: {
          audit: 'plan',
        },
      },
      projects: {
        low: {
          maxTier: 'routine',
          approvalMode: 'auto_edit',
        },
        high: {
          maxTier: 'architecture',
          approvalMode: 'yolo',
          stages: {
            execute: 'architecture',
          },
        },
      },
    });
    let low = resolveRoute({ stage: 'execute', projectId: 'low' }, routing);
    assert.equal(low.model, HAIKU, 'a lower project ceiling caps the stage tier');
    assert.deepEqual(low.ceiling, { maxTier: 'routine', approvalMode: 'auto_edit' });
    assert.equal(low.sources.maxTier, 'project');

    let high = resolveRoute({ stage: 'execute', projectId: 'high' }, routing);
    assert.equal(high.ceiling.maxTier, 'planning', 'a higher project ceiling is ignored');
    assert.equal(high.sources.maxTier, 'global');
    assert.equal(high.tier, 'planning', 'a project tier above the ceiling is capped');
    let audit = resolveRoute({ stage: 'audit', projectId: 'high' }, routing);
    assert.equal(audit.ceiling.approvalMode, 'plan', 'a project cannot widen the stage tool ceiling');
    assert.equal(audit.sources.approvalMode, 'stage');
  });

  it('escalates in limited steps with a reason, and leaves premium to the owner authorization', () => {
    let escalated = resolveRoute({
      stage: 'execute',
      complexity: 'low',
      escalation: {
        steps: 3,
        reason: 'rework cycle 1 after a failed audit',
      },
    }, policy());
    assert.equal(escalated.model, SONNET);
    assert.equal(escalated.tier, 'planning', 'escalation.maxSteps (1) limits the steps');
    assert.equal(escalated.source, 'escalation');
    assert.match(escalated.reason, /escalated routine -> planning: rework cycle 1/);

    let noReason = resolveRoute({ escalation: { steps: 1 } }, policy());
    assert.equal(noReason.refused, true);
    let refusal = enforced(noReason);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.refusal.reason, 'escalation_without_reason', 'Agent Pool reports the Portal refusal');

    let premium = resolveRoute({ escalation: { tier: 'premium', reason: 'hard problem' } }, policy());
    assert.equal(premium.model, OPUS);
    assert.equal(enforced(premium).refusal.reason, 'tier_guard', 'Opus still needs allowPremium and an authorization record');
    let authorized = resolveRoute({
      model: OPUS,
      authorization: {
        approvedBy: 'owner',
        reason: 'named review',
      },
    }, policy({ allowPremium: true }));
    assert.equal(enforced(authorized, mergeModelRouting(builtInModelRouting(), { allowPremium: true })).ok, true);
    assert.equal(enforced(resolveRoute({ model: 'claude-fable-5' }, policy())).refusal.reason, 'unknown_model',
      'Fable has no tier until the owner classifies it');
  });

  it('gives deterministic stages no model and refuses an unknown stage', () => {
    let close = resolveRoute({ stage: 'close' }, policy());
    assert.equal(close.deterministic, true);
    assert.equal(close.model, null);
    assert.equal(enforced(close).refusal.reason, 'deterministic_operation');
    assert.equal(resolveRoute({ stage: 'improvise' }, policy()).reason, 'unknown_stage');
  });
});

describe('resource editor: preview, validation and saving', () => {
  it('previews every model stage with its route, layers and the launch verdict, including a draft', () => {
    let preview = previewPolicy({ projectId: 'shop', role: 'release-manager' }, {
      providers: null,
      modelRouting: {
        projects: {
          shop: {
            maxTier: 'planning',
          },
        },
        overrides: {
          stages: {
            consult: OPUS,
          },
        },
      },
    });
    assert.ok(preview.rows.length >= 10);
    assert.equal(preview.rows.some(row => row.stage === 'close'), false, 'deterministic stages run no model');
    let execute = preview.rows.find(row => row.stage === 'execute');
    assert.equal(execute.model, HAIKU);
    assert.equal(execute.sources.tier, 'role');
    assert.equal(execute.maxTier, 'planning');
    assert.equal(execute.allowed, true);
    let consult = preview.rows.find(row => row.stage === 'consult');
    assert.equal(consult.model, OPUS);
    assert.equal(consult.allowed, false, 'the preview shows what Agent Pool would refuse');
    assert.equal(consult.refusal.reason, 'tier_guard');
    assert.equal(preview.subagents.model, HAIKU);
  });

  it('keeps the read-only stage guard off by default and shows the stages it covers', () => {
    let off = previewPolicy({}, { providers: null, modelRouting: {} });
    assert.ok(off.rows.every(row => row.readOnly === false), 'off by default');
    let on = previewPolicy({}, { providers: null, modelRouting: { readOnlyStages: ['audit'] } });
    assert.deepEqual(on.rows.filter(row => row.readOnly).map(row => row.stage), ['audit']);
  });

  it('reports invalid entries instead of saving them', () => {
    let errors = validatePolicyDocument({
      providers: {
        enabled: ['claude', 'gemini-x'],
        default: 'codex',
      },
      modelRouting: {
        maxTier: 'premium',
        stages: {
          execute: 'galaxy',
        },
        limits: {
          default: {
            softSeconds: 30,
            hardSeconds: 10,
          },
        },
        toolCeilings: {
          stages: {
            audit: 'root',
          },
        },
        observedModel: {
          onMismatch: 'ignore',
        },
        readOnlyStages: 'audit',
        projects: {
          shop: {
            maxTier: 'premium',
          },
        },
      },
    });
    for (let pattern of [/providers.enabled: unknown provider "gemini-x"/, /providers.default/, /modelRouting.maxTier/, /stages.execute/, /limits.default/, /toolCeilings.stages.audit/, /observedModel/, /readOnlyStages/, /projects.shop.maxTier/]) {
      assert.ok(errors.some(error => pattern.test(error)), `${pattern} in ${errors.join(' | ')}`);
    }
  });

  it('saves into the temporary settings file only, keeps other settings, and refuses a stale edit', () => {
    let configPath = process.env.PORTAL_CONFIG_PATH;
    fs.writeFileSync(configPath, JSON.stringify({
      projects: [],
      agentPortal: {
        teamMemoryRoot: '/tmp/team-memory',
      },
    }));
    let loaded = readPolicyDocument();
    let saved = savePolicyDocument({
      providers: {
        enabled: ['claude'],
        default: 'claude',
      },
      modelRouting: {
        stages: {
          execute: 'routine',
        },
      },
      baseRevision: undefined,
    });
    assert.equal(saved.ok, true);
    let written = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(written.agentPortal.teamMemoryRoot, '/tmp/team-memory');
    assert.equal(written.agentPortal.modelRouting.stages.execute, 'routine');
    assert.notEqual(saved.revision, undefined);
    let stale = savePolicyDocument({
      providers: null,
      modelRouting: {},
      baseRevision: 'not-the-current-revision',
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, 409);
    assert.ok(loaded);
  });
});
