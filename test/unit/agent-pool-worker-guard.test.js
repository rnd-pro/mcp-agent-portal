import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HOOK_GUARDED_PROVIDERS, unguardedWorkerRefusal } from '../../packages/agent-pool-mcp/src/runner/worker-guard.js';

const CARD_EXECUTE = { stage: 'execute', workItemId: 'card-1' };

describe('git guard of workflow workers: only hook-guarded runners run a card execute stage', () => {
  it('refuses each runner without an Agent Pool pre-tool hook for the execute stage of a card', () => {
    for (let provider of ['kimi']) {
      let refusal = unguardedWorkerRefusal([provider], CARD_EXECUTE);
      assert.equal(refusal?.reason, 'unguarded_worker', provider);
      assert.equal(refusal.provider, provider);
      assert.equal(refusal.stage, 'execute');
      assert.match(refusal.message, /installs no pre-tool hook for the \w+ runner/);
    }
  });

  it('keeps the Claude Code, Codex, OpenCode and Antigravity runs, whose guards refuse git history writes', () => {
    assert.deepEqual(HOOK_GUARDED_PROVIDERS, ['claude', 'codex', 'opencode', 'antigravity']);
    assert.equal(unguardedWorkerRefusal(['claude'], CARD_EXECUTE), null);
    assert.equal(unguardedWorkerRefusal(['codex'], CARD_EXECUTE), null);
    assert.equal(unguardedWorkerRefusal(['opencode'], CARD_EXECUTE), null);
    assert.equal(unguardedWorkerRefusal(['antigravity'], CARD_EXECUTE), null);
  });

  it('refuses a fallback chain that reaches an unguarded runner', () => {
    let refusal = unguardedWorkerRefusal(['claude', 'kimi'], CARD_EXECUTE);
    assert.equal(refusal?.provider, 'kimi');
  });

  it('refuses a read-only or orchestrate-only turn of any stage on an unguarded runner', () => {
    for (let stage of ['audit', 'orchestrate', 'delegate']) {
      let run = { stage, workItemId: null, restricted: true };
      assert.equal(unguardedWorkerRefusal(['kimi'], run)?.reason, 'unguarded_worker', stage);
      assert.equal(unguardedWorkerRefusal([...HOOK_GUARDED_PROVIDERS, 'mock'], run), null);
    }
  });

  it('does not refuse other stages or runs without a card', () => {
    assert.equal(unguardedWorkerRefusal(['kimi'], { stage: 'audit', workItemId: 'card-1' }), null);
    assert.equal(unguardedWorkerRefusal(['kimi'], { stage: 'delegate', workItemId: null }), null);
    assert.equal(unguardedWorkerRefusal(['kimi'], { stage: 'execute', workItemId: null }), null);
  });
});
