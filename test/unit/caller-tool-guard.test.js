import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { guardToolCall } from '../../src/node/server/caller-audit.js';
import { CHILD_TOOL_ACTIONS, MCP_CALLER_ACTIONS, childToolAction, recordIdOf } from '../../src/node/server/caller-actions.js';
import { browserToolRefusal } from '../../src/node/server/browser-tool-policy.js';
import { agentWriteChangesLimits } from '../../src/node/server/agent-file-limits.js';

const CALLERS = Object.freeze({
  agent: { type: 'agent_run', name: 'backend-engineer', taskId: 'task-agent', runId: 'run-agent' },
  main: { type: 'agent_run', name: 'orchestrator', taskId: 'task-main', runId: 'run-main' },
  owner: { type: 'owner_page', name: 'owner', taskId: null, runId: null },
  unidentified: { type: 'unidentified', name: 'unidentified', taskId: null, runId: null },
});

let harness;

beforeEach(() => {
  harness = createBoardHarness();
});

afterEach(async () => {
  await harness.close();
  harness.remove();
  harness = null;
});

function rows() {
  let all = [];
  for (let event of Object.values(harness.sg.get('workflowTransitions') || {})) {
    if (event?.eventType !== 'caller.action') continue;
    all.push(event.records?.[0] ?? event.sideEffects?.[0]);
  }
  return all.filter(row => row?.type === 'caller-action');
}

describe('child tools that write resource groups are classified', () => {
  it('maps create_group and delete_group to a limit write and leaves reads alone', () => {
    assert.deepEqual(childToolAction('agent-pool', 'create_group'), { action: 'settings.limits', target: 'settings.groups' });
    assert.deepEqual(childToolAction('agent-pool', 'delete_group'), { action: 'settings.limits', target: 'settings.groups' });
    assert.equal(childToolAction('agent-pool', 'list_groups'), null);
    assert.equal(childToolAction('agent-pool', 'constructor'), null);
    assert.equal(childToolAction('unknown-server', 'create_group'), null);
    assert.ok(Object.isFrozen(CHILD_TOOL_ACTIONS));
  });
});

describe('a guarded tool call leaves one row and runs only for a caller that may act', () => {
  let groupAction = { action: 'settings.limits', target: 'settings.groups' };

  it('refuses an agent run without calling the tool, and journals the refusal once', async () => {
    let called = false;
    let verdict = await guardToolCall({ stateGraph: harness.sg, caller: CALLERS.agent, ...groupAction }, async () => {
      called = true;
      return { content: [] };
    });
    assert.equal(called, false);
    assert.equal(typeof verdict.refusal, 'string');
    assert.equal(verdict.result, null);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].result, 'refused');
    assert.equal(rows()[0].action, 'settings.limits');
  });

  it('refuses the MAIN run the same way', async () => {
    let verdict = await guardToolCall({ stateGraph: harness.sg, caller: CALLERS.main, ...groupAction }, async () => ({}));
    assert.equal(typeof verdict.refusal, 'string');
    assert.equal(rows()[0].result, 'refused');
  });

  it('runs the tool for the owner page and records it as accepted', async () => {
    let verdict = await guardToolCall({ stateGraph: harness.sg, caller: CALLERS.owner, ...groupAction }, async () => ({ content: [] }));
    assert.equal(verdict.refusal, null);
    assert.deepEqual(verdict.result, { content: [] });
    assert.equal(rows()[0].result, 'accepted');
  });

  it('runs the tool for an unidentified local program as before and records it', async () => {
    let verdict = await guardToolCall({ stateGraph: harness.sg, caller: CALLERS.unidentified, ...groupAction }, async () => ({}));
    assert.equal(verdict.refusal, null);
    assert.equal(rows()[0].caller.type, 'unidentified');
  });

  it('journals a tool answer flagged as an error as failed and returns it unchanged', async () => {
    let answer = { content: [{ type: 'text', text: 'bad group' }], isError: true };
    let verdict = await guardToolCall({ stateGraph: harness.sg, caller: CALLERS.owner, ...groupAction }, async () => answer);
    assert.equal(verdict.result, answer);
    assert.equal(rows()[0].result, 'failed');
    assert.equal(rows()[0].reason, 'tool_error');
  });

  it('journals a throwing tool as failed and rethrows', async () => {
    await assert.rejects(guardToolCall({ stateGraph: harness.sg, caller: CALLERS.owner, ...groupAction }, async () => {
      throw new Error('child down');
    }), /child down/);
    assert.equal(rows()[0].result, 'failed');
    assert.equal(rows()[0].reason, 'exception');
  });
});

describe('browser tool names must be strings before the allow-list is read', () => {
  it('refuses a one-element array name that would pass a loose check', () => {
    assert.notEqual(browserToolRefusal('agent-pool', 'tools/call', { name: ['create_group'] }), null);
  });

  it('refuses a non-string server name and a non-string method', () => {
    assert.notEqual(browserToolRefusal(['agent-pool'], 'tools/call', { name: 'list_groups' }), null);
    assert.notEqual(browserToolRefusal('agent-pool', undefined, {}), null);
  });

  it('keeps an allow-listed string name allowed', () => {
    assert.equal(browserToolRefusal('agent-pool', 'tools/call', { name: 'list_groups' }), null);
  });
});

describe('journal targets carry only record ids and known control names', () => {
  it('keeps a well-formed id and replaces anything else with a placeholder', () => {
    assert.equal(recordIdOf('board-1', 'default'), 'board-1');
    assert.equal(recordIdOf(undefined, 'default'), 'default');
    assert.equal(recordIdOf('', 'default'), 'default');
    assert.equal(recordIdOf('x'.repeat(129), 'default'), 'invalid');
    assert.equal(recordIdOf('<script>', 'default'), 'invalid');
    assert.equal(recordIdOf(['a'], 'default'), 'invalid');
  });

  it('records a known control and an unknown one as a placeholder', () => {
    assert.equal(MCP_CALLER_ACTIONS.control_board.target({ boardId: 'b', control: 'drain' }), 'board:b:drain');
    assert.equal(MCP_CALLER_ACTIONS.control_board.target({ boardId: 'b', control: 'secret text' }), 'board:b:invalid');
  });

  it('does not copy an oversized column id into the target', () => {
    let target = MCP_CALLER_ACTIONS.update_column.target({ columnId: 'c'.repeat(5500) });
    assert.equal(target, 'column:invalid');
  });
});

describe('an agent definition write counts as a limit write only when a limit changes', () => {
  let stored = '---\nname: reviewer\nresource_group: balanced\n---\nRole text.\n';

  it('allows a role-text edit that keeps the limits', () => {
    let next = '---\nname: reviewer\nresource_group: balanced\n---\nA new role text.\n';
    assert.equal(agentWriteChangesLimits('agents/reviewer.md', stored, next), false);
  });

  it('counts a changed resource group as a limit write', () => {
    let next = stored.replace('balanced', 'maximum');
    assert.equal(agentWriteChangesLimits('agents/reviewer.md', stored, next), true);
  });

  it('counts an alias key such as group as a limit write', () => {
    let next = '---\nname: reviewer\ngroup: maximum\n---\nRole text.\n';
    assert.equal(agentWriteChangesLimits('agents/reviewer.md', stored, next), true);
  });

  it('compares the folder case-insensitively', () => {
    let next = stored.replace('balanced', 'maximum');
    assert.equal(agentWriteChangesLimits('Agents/reviewer.md', stored, next), true);
  });

  it('treats a new file that sets a limit as a limit write, and one that sets none as a plain write', () => {
    assert.equal(agentWriteChangesLimits('agents/new.md', null, stored), true);
    assert.equal(agentWriteChangesLimits('agents/new.md', null, '---\nname: new\n---\nText.\n'), false);
  });

  it('counts unreadable content as a change', () => {
    assert.equal(agentWriteChangesLimits('agents/reviewer.md', stored, 'no frontmatter at all'), true);
  });

  it('never counts a file outside agents/ as a limit write', () => {
    assert.equal(agentWriteChangesLimits('notes/reviewer.md', stored, stored.replace('balanced', 'maximum')), false);
  });
});
