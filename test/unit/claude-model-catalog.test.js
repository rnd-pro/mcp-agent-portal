import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getDefaultProviderModels } from '../../src/node/adapters/index.js';

const ROUTING_ENV = 'AGENT_POOL_MODEL_ROUTING';

function servedClaudeIds(routing) {
  let previous = process.env[ROUTING_ENV];
  process.env[ROUTING_ENV] = JSON.stringify(routing);
  try {
    return getDefaultProviderModels().claude.map(model => model.id);
  } finally {
    if (previous === undefined) {
      delete process.env[ROUTING_ENV];
    } else {
      process.env[ROUTING_ENV] = previous;
    }
  }
}

describe('served Claude model list', () => {
  it('omits fable models and aliases when the routing policy disables fable', () => {
    let ids = servedClaudeIds({ disabledModels: ['fable'] });

    assert.equal(ids.includes('fable'), false);
    assert.equal(ids.includes('claude-fable-5-2'), false);
    assert.ok(ids.includes('default'));
    assert.ok(ids.includes('opus'));
    assert.ok(ids.includes('claude-opus-5-5'));
  });

  it('lists fable models and aliases when the routing policy disables nothing', () => {
    let ids = servedClaudeIds({ disabledModels: [] });

    assert.ok(ids.includes('fable'));
    assert.ok(ids.includes('claude-fable-5-2'));
  });
});
