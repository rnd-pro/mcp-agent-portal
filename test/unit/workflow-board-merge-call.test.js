import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  handleWorkflowBoardTool,
  WORKFLOW_BOARD_TOOLS,
} from '../../src/node/proxy/workflow-board-tools.js';

const gitMerge = { number: 7, head: 'd'.repeat(40), base: 'b'.repeat(40), auditCardId: 'reviewed' };
const request = { action: 'commit_card', cardId: 'delivery', runId: 'turn', gitMerge };

function fixture(verifiedScope = {}) {
  let calls = [];
  let context = { verifiedScope, verifiedTaskId: 'task', verifiedSlug: 'orchestrator', freshCaller: () => ({ taskId: 'task' }) };
  let workflowService = {
    commitCardForCard(args, caller) {
      calls.push({ args, caller });
      return { ok: false, reason: 'audit_superseded' };
    },
  };
  return {
    calls,
    context,
    call: args => handleWorkflowBoardTool({}, 'workflow_board', args, 'mcp', { context, workflowService }),
  };
}

it('forwards only the merge fields and keeps the verified caller on commit_card', async () => {
  let { calls, context, call } = fixture();
  let result = JSON.parse((await call(request)).content[0].text);
  assert.equal(calls.length, 1);
  let [{ args, caller }] = calls;
  assert.deepEqual(args, { cardId: 'delivery', runId: 'turn', gitMerge });
  assert.equal(caller.action, 'commit_card');
  assert.equal(caller.verifiedTaskId, context.verifiedTaskId);
  assert.equal(caller.freshCaller, context.freshCaller);
  assert.equal(result.ok, false);
  assert.equal(result.result.reason, 'audit_superseded');
  assert.doesNotMatch(result.hints.join(' '), /update_item/);
  let help = JSON.parse((await call({ action: 'help' })).content[0].text);
  assert.match(help.actions.commit_card.description, /gitMerge/);
  assert.equal(WORKFLOW_BOARD_TOOLS[0].inputSchema.properties.gitMerge.additionalProperties, false);
});

it('rejects mixed and malformed merge requests before filtering or dispatch', async () => {
  let { calls, call } = fixture();
  for (let patch of [
    { action: 'help' }, { boardId: 'board' }, { decision: 'finish' }, { preview: {} },
    { verifiedTaskId: 'task' }, { gitMerge: { ...gitMerge, auditCardId: '' } },
    { runId: '' }, { gitMerge: null }, { gitMerge: { ...gitMerge, number: 1.5 } },
    { gitMerge: { ...gitMerge, head: 'D'.repeat(40) } },
    { gitMerge: { ...gitMerge, base: 'abc' } },
    { gitMerge: { ...gitMerge, extra: true } },
    { gitMerge: { ...gitMerge, ...JSON.parse('{"__proto__":{}}') } },
  ]) {
    let response = await call({ ...request, ...patch });
    assert.equal(response.isError, true);
    assert.match(JSON.parse(response.content[0].text).error, /gitMerge/);
  }
  assert.equal(calls.length, 0);
});

it('keeps a diagnostic turn read-only even with a well-formed merge request', async () => {
  let { calls, call } = fixture({ diagnostic: true });
  let response = await call(request);
  assert.equal(response.isError, true);
  assert.match(JSON.parse(response.content[0].text).error, /recovery turn/);
  assert.equal(calls.length, 0);
});

it('keeps commit decisions and previews on their usual dispatch path', async () => {
  let { calls, call } = fixture();
  let card = { cardId: 'card', boardId: 'board' };
  for (let choice of [{}, { decision: 'finish', reason: 'delivered' }, { preview: { slug: 'demo' } }]) {
    await call({ action: 'commit_card', ...card, ...choice });
    assert.deepEqual(calls.at(-1).args, { ...card, ...choice });
  }
  assert.equal(calls.length, 3);
});
