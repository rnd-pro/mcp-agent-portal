import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { claudeRunGuard, decideToolUse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';

const BOARD_TOOL = 'mcp__agent-portal__workflow_board';
const HUB_TOOL = 'mcp__agent-portal__call_tool';
const ROLE_CHOICE = { execute: { agent: 'backend-engineer', reason: 'server-side change' } };

function orchestrateGuard(workItemId = 'card-1') {
  return claudeRunGuard({ stage: 'orchestrate', access: { enforced: false }, operations: null, workItemId });
}

function boardEvent(input) {
  return { tool_name: BOARD_TOOL, tool_input: { boardId: 'agent-workflow-default', cardId: 'card-1', ...input } };
}

describe('orchestrate stage may record the role choice on the card', () => {
  it('allows update_item whose patch only sets metadata.roleChoice', () => {
    let refusal = decideToolUse(boardEvent({
      action: 'update_item',
      patch: { metadata: { roleChoice: ROLE_CHOICE } },
    }), orchestrateGuard());

    assert.equal(refusal, null);
  });

  it('allows the same role choice forwarded through the hub call_tool', () => {
    let refusal = decideToolUse({
      tool_name: HUB_TOOL,
      tool_input: {
        name: 'workflow_board',
        arguments: { action: 'update_item', cardId: 'card-1', patch: { metadata: { roleChoice: ROLE_CHOICE } } },
      },
    }, orchestrateGuard());

    assert.equal(refusal, null);
  });

  it('refuses update_item that changes any other card field', () => {
    let refusal = decideToolUse(boardEvent({
      action: 'update_item',
      patch: { title: 'renamed', metadata: { roleChoice: ROLE_CHOICE } },
    }), orchestrateGuard());

    assert.match(refusal, /Only reading MCP tools run here/);
  });

  it('refuses update_item that sets metadata other than the role choice', () => {
    let refusal = decideToolUse(boardEvent({
      action: 'update_item',
      patch: { metadata: { escalation: { lastEscalation: { kind: 'rework' } } } },
    }), orchestrateGuard());

    assert.match(refusal, /Only reading MCP tools run here/);
  });

  it('refuses the role choice written to another card than the one the run works on', () => {
    let refusal = decideToolUse(boardEvent({
      cardId: 'card-2',
      action: 'update_item',
      patch: { metadata: { roleChoice: ROLE_CHOICE } },
    }), orchestrateGuard('card-1'));

    assert.match(refusal, /Only reading MCP tools run here/);
  });

  it('refuses the role choice when the run carries no work item', () => {
    let refusal = decideToolUse(boardEvent({
      action: 'update_item',
      patch: { metadata: { roleChoice: ROLE_CHOICE } },
    }), orchestrateGuard(null));

    assert.match(refusal, /Only reading MCP tools run here/);
  });
});
