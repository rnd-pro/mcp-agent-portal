import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveRoute } from '../../src/node/resource-policy/resolve-route.js';
import { resolveExecutorPolicy } from '../../src/node/resource-policy/executor-capabilities.js';
import { previewPolicy, validatePolicyDocument } from '../../src/node/resource-policy/policy-editor.js';
import { builtInModelRouting, mergeModelRouting } from '../../packages/agent-pool-mcp/src/runner/model-routing.js';
import { providerSettingsOf } from '../../packages/agent-pool-mcp/src/runner/provider-policy.js';

function policies({ providers = null, modelRouting = {} } = {}) {
  return {
    routing: mergeModelRouting(builtInModelRouting(), modelRouting),
    providerSettings: providerSettingsOf(providers),
    executors: resolveExecutorPolicy(modelRouting),
  };
}

// The executor is chosen by the capabilities the policy declares, never by a provider name in code.
describe('capability-based executor selection', () => {
  it('keeps the Claude Code-only installation on claude for every stage', () => {
    let current = policies();
    for (let stage of Object.keys(current.routing.stages)) {
      let route = resolveRoute({ stage }, current);
      assert.equal(route.provider, 'claude', stage);
      assert.equal(route.sources.provider, 'global', stage);
    }
    assert.deepEqual(resolveRoute({ stage: 'orchestrate' }, current).executor.required, ['run-guard']);
  });

  it('skips the default provider that lacks a required capability for the next eligible enabled one', () => {
    let current = policies({
      providers: {
        enabled: ['kimi', 'claude'],
        default: 'kimi',
      },
      modelRouting: {
        models: {
          kimi: {
            routine: 'kimi-code/k3',
            planning: 'kimi-code/k3',
            architecture: 'kimi-code/k3',
          },
        },
      },
    });
    let execute = resolveRoute({ stage: 'execute' }, current);
    assert.equal(execute.provider, 'kimi');
    let orchestrate = resolveRoute({ stage: 'orchestrate' }, current);
    assert.equal(orchestrate.provider, 'claude');
    assert.equal(orchestrate.sources.provider, 'capability');
    assert.deepEqual(orchestrate.executor.skipped, [{ provider: 'kimi', missing: ['run-guard'] }]);
  });

  it('follows the declared capabilities and stage requirements of the policy', () => {
    let current = policies({
      modelRouting: {
        executors: {
          capabilities: {
            claude: ['code-edit', 'shell'],
          },
          required: {
            stages: {
              execute: ['native-subagents'],
            },
          },
        },
      },
    });
    let execute = resolveRoute({ stage: 'execute' }, current);
    assert.equal(execute.refused, true);
    assert.equal(execute.reason, 'no_capable_executor');
    assert.match(execute.message, /claude lacks native-subagents/);
    assert.equal(resolveRoute({ stage: 'chat' }, current).provider, 'claude');
  });

  it('refuses a pinned provider without the capabilities instead of replacing it', () => {
    let current = policies({
      providers: {
        enabled: ['claude', 'codex', 'antigravity'],
        default: 'claude',
      },
    });
    let pinned = resolveRoute({ stage: 'orchestrate', provider: 'kimi' }, {
      ...current, providerSettings: providerSettingsOf({ enabled: ['claude', 'kimi'] }),
    });
    assert.equal(pinned.refused, true);
    assert.equal(pinned.reason, 'executor_lacks_capability');
    assert.equal(resolveRoute({ stage: 'execute', provider: 'codex' }, current).provider, 'codex');
    assert.equal(resolveRoute({ stage: 'orchestrate', provider: 'codex' }, current).provider, 'codex');
    assert.equal(resolveRoute({ stage: 'orchestrate', provider: 'antigravity' }, current).provider, 'antigravity');
    assert.equal(resolveRoute({ stage: 'execute', provider: 'antigravity' }, current).provider, 'antigravity');
  });

  it('validates the executor policy and shows the requirement in the editor preview', () => {
    assert.deepEqual(validatePolicyDocument({
      providers: null,
      modelRouting: {
        executors: {
          capabilities: {
            claude: ['teleport'],
          },
        },
      },
    }), ['modelRouting.executors.capabilities.claude: unknown capability "teleport" (code-edit, shell, mcp-hub, native-subagents, session-resume, run-guard, read-only-guard)']);
    let preview = previewPolicy({}, {
      providers: null,
      modelRouting: {
        readOnlyStages: ['audit'],
      },
    });
    let audit = preview.rows.find(row => row.stage === 'audit');
    assert.equal(audit.provider, 'claude');
    assert.deepEqual(audit.executor.required, ['read-only-guard']);
    assert.ok(preview.policy.executors.capabilities.claude.includes('run-guard'));
  });
});
