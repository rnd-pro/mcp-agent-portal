// The permanent "Improvement proposals" card: nothing moves, runs, splits, rewrites or deletes it, its items start no
// model run, and one owner approval of the revision on screen creates one task in the target project.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DISCUSSION_CARD_ID } from '../../src/iso/workflow-board.js';
import { projectTabSummary } from '../../src/node/project-tab-summary.js';
import { browserPath, browserWritable } from '../../src/node/proxy/browser-state.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { agentPrincipal, daemonPrincipal, humanPrincipal, mcpClientPrincipal } from '../../src/node/server/principal.js';
import { createWorkflowBoardRoutes } from '../../src/node/server/routes/workflow-board-routes.js';
import { closeTestBoard, openTestBoard } from './support/workflow-board-fixture.js';

let owner = { principal: humanPrincipal({ label: 'local-human' }) };
let agent = { principal: agentPrincipal({ slug: 'orchestrator' }) };
let daemon = { principal: daemonPrincipal() };
let mcp = { principal: mcpClientPrincipal() };

let tmpDir;
let board;
let proposals;
let delegated;

function open({ restart = false } = {}) {
  board = openTestBoard(tmpDir, { onDelegate: args => delegated.push(args) });
  if (restart) board.sg.load();
  proposals = board.service.improvementProposals;
}

let finding = (values = {}) => ({
  kind: 'problem',
  projectId: 'shop',
  finding: 'The export job drops the last row.',
  proposedChange: 'Flush the writer before closing the file.',
  expectedBenefit: 'Complete exports.',
  acceptanceCriteria: ['An export of 100 rows has 100 rows.'],
  evidence: [{ type: 'commit', ref: 'abcdef1' }],
  ...values,
});
let record = (values, context = agent) => {
  let result = proposals.record(finding(values), context);
  assert.equal(result.ok, true, result.message);
  return result.item;
};
let item = id => proposals.list(owner).items.find(entry => entry.id === id);
let approve = (...items) => proposals.approve({ items: items.map(({ id, revision }) => ({ id, revision })) }, owner);
let storedCard = () => board.sg.get(`workflowCards/${DISCUSSION_CARD_ID}`);
let workCards = () => Object.values(board.sg.get('workflowCards')).filter(card => card.id !== DISCUSSION_CARD_ID);
let runs = () => Object.keys(board.sg.get('workflowRuns') ?? {});

function closeTask(cardId, columnId, reason = 'Closed.') {
  let card = board.sg.get(`workflowCards/${cardId}`);
  board.sg.commit([{
    op: 'set',
    path: `workflowCards/${cardId}`,
    value: { ...card, columnId, metadata: { ...card.metadata, resolution: { status: columnId, reason } } },
  }], 'test');
}

describe('improvement proposals card', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proposals-'));
    delegated = [];
    open();
    for (let id of ['shop', 'blog']) board.sg.commit([{ op: 'set', path: `projects/${id}`, value: { id, name: id } }], 'test');
  });

  afterEach(async () => {
    await closeTestBoard(board, tmpDir);
  });

  it('rests in the decision column, waits for nobody and shows its counts', () => {
    record();
    let card = board.service.getBoardProjection({ cardView: 'face' }).columns
      .find(column => column.id === 'needs-decision').cards[0];
    assert.equal(card.id, DISCUSSION_CARD_ID);
    assert.equal(card.waiting, null);
    assert.deepEqual(card.metadata.proposals, { open: 1 });
    assert.deepEqual(projectTabSummary(board.sg), {});
  });

  it('never moves or runs after comments, replies, board passes and a restart', async () => {
    record();
    let before = storedCard();
    for (let context of [owner, agent]) {
      let reply = board.service.replyToCard({ cardId: DISCUSSION_CARD_ID, body: 'Go on.' }, context);
      assert.equal(reply.failures[0].gate, 'protected_card');
    }
    assert.deepEqual(storedCard(), before);
    for (let context of [owner, agent]) {
      assert.equal(board.service.addCardComment({ cardId: DISCUSSION_CARD_ID, body: 'Noted.' }, context).ok, true);
    }
    let commented = storedCard();
    assert.equal(commented.metadata.comments.length, 2);
    let pass = async () => {
      await board.service.reconcileTick.tickOnce();
      await board.service.reconcileWorkflowRecovery({ force: true });
      board.clock.now += 30 * 24 * 3600 * 1000;
      await board.service.reconcileTick.tickOnce();
    };
    await pass();
    await board.sg.flushChatWrites();
    board.sg.flush();
    open({ restart: true });
    await pass();
    assert.deepEqual(storedCard(), commented);
    assert.equal(commented.columnId, 'needs-decision');
    assert.deepEqual(runs(), []);
    assert.deepEqual(delegated, []);
  });

  it('refuses every other card operation to people, agents and the board itself', async () => {
    record();
    board.service.createOrUpdateCard({ id: 'other', title: 'Other', columnId: 'backlog' }, owner.principal);
    let before = storedCard();
    let id = { cardId: DISCUSSION_CARD_ID };
    let calls = {
      createWorkItem: { id: DISCUSSION_CARD_ID, title: 'Mine' },
      updateWorkItem: { ...id, patch: { title: 'Mine', metadata: {} } },
      requestWorkflowTransition: { ...id, toColumnId: 'ready', force: true, reason: 'x' },
      deleteWorkItem: { ...id, force: true },
      decomposeWorkItem: { ...id, childItems: [{ title: 'Part' }] },
      enqueueWorkflowCard: id,
      orchestrateWorkItem: { ...id, force: true },
      controlWorkItem: { ...id, action: 'resume' },
      resumeWorkItem: id,
      claimWorkItem: id,
      releaseWorkItem: id,
      linkDependency: { ...id, dependsOn: ['other'] },
      unlinkDependency: { ...id, dependsOn: ['other'] },
      replyToCard: { ...id, body: 'x' },
      answerOwner: { ...id, body: 'x' },
      applyInputRevision: { ...id, revision: 9 },
      retireWorkItem: id,
      completeCard: { ...id, reason: 'x' },
      commitCardForCard: id,
      reviewCardCommitForCard: { ...id, commitReview: {} },
      exportWorkflowWorkItem: id,
    };
    for (let [method, args] of Object.entries(calls)) {
      for (let context of [owner, agent, daemon, mcp]) {
        let result = await board.service[method](args, context);
        assert.equal(result.ok, false, `${method} for ${context.principal.kind}`);
        assert.equal(result.failures?.[0].gate, 'protected_card', `${method} for ${context.principal.kind}`);
      }
    }
    assert.equal(board.service.enqueueWorkItem(board.service.ensureBoard(), storedCard()).ok, false);
    let child = await board.service.createWorkItem({ title: 'Child', parentCardId: DISCUSSION_CARD_ID }, agent);
    assert.equal(child.failures[0].gate, 'protected_card');
    for (let action of ['pause', 'cancel', 'priority']) {
      let result = await board.service.ownerControls.apply({ ...id, action, commandId: action }, owner).catch(error => error);
      assert.notEqual(result.ok, true, action);
    }
    assert.deepEqual(storedCard(), before);
    assert.deepEqual(board.service.listQueueEntries('agent-workflow-default'), []);
    assert.equal(workCards().length, 1);
  });

  it('refuses the board tool of an agent', async () => {
    record();
    let before = storedCard();
    let calls = [
      { action: 'delete_item' },
      { action: 'update_item', patch: { metadata: { proposals: {} } } },
      { action: 'transition', toColumnId: 'ready' },
      { action: 'decompose', childItems: [{ title: 'Part' }] },
      { action: 'reply', body: 'Approved.' },
    ];
    for (let args of calls) {
      let result = await handleWorkflowBoardTool({ workflowBoardService: board.service }, 'workflow_board', {
        ...args,
        cardId: DISCUSSION_CARD_ID,
      }, 'mcp', { workflowService: board.service, verifiedSlug: 'orchestrator' });
      assert.match(JSON.stringify(result), /protected_card/, args.action);
    }
    assert.deepEqual(storedCard(), before);
  });

  it('refuses raw state writes to the card, its queue and the items', () => {
    let refused = [
      { op: 'delete', path: `workflowCards/${DISCUSSION_CARD_ID}` },
      { op: 'set', path: `workflowCards/${DISCUSSION_CARD_ID}/columnId`, value: 'ready' },
      { op: 'set', path: 'workflowCards', value: {} },
      { op: 'set', path: 'workflowQueueEntries/x', value: { cardId: DISCUSSION_CARD_ID } },
      { op: 'set', path: 'improvementProposals/x/state', value: 'approved' },
    ];
    for (let op of refused) assert.equal(browserWritable([op]), false, op.path);
    assert.equal(browserWritable([{ op: 'set', path: 'ui/activeSection', value: DISCUSSION_CARD_ID }]), true);
    assert.equal(browserPath('improvementProposals'), false);
  });

  it('refuses raw state writes to registered projects', () => {
    for (let path of ['projects', 'projects/x', 'projects/x/teamMemoryKey', 'projects/x/name']) {
      assert.equal(browserWritable([{ op: 'merge', path, value: {} }]), false, path);
    }
    assert.equal(browserPath('projects/x'), true);
  });

  it('ignores a planted queue entry', async () => {
    record();
    let before = storedCard();
    board.sg.commit([{
      op: 'set',
      path: 'workflowQueueEntries/planted',
      value: { admissionId: 'planted', cardId: DISCUSSION_CARD_ID, boardId: 'agent-workflow-default', notBefore: null },
    }], 'test');
    await board.service.reconcileTick.tickOnce();
    assert.deepEqual(storedCard(), before);
    assert.deepEqual(delegated, []);
  });
});

describe('improvement proposal items', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proposals-'));
    delegated = [];
    open();
    for (let id of ['shop', 'blog']) board.sg.commit([{ op: 'set', path: `projects/${id}`, value: { id, name: id } }], 'test');
  });

  afterEach(async () => {
    await closeTestBoard(board, tmpDir);
  });

  it('starts no run when an item is recorded or changed', async () => {
    let first = record();
    let revised = proposals.revise({ ...first, patch: { proposedChange: 'Close the writer first.' } }, agent);
    assert.equal(revised.item.revision, 2);
    assert.deepEqual(revised.item.history.at(-1).before, { proposedChange: first.proposedChange });
    await board.service.reconcileTick.tickOnce();
    assert.deepEqual(runs(), []);
    assert.deepEqual(delegated, []);
    assert.deepEqual(workCards(), []);
  });

  it('keeps one item for a repeated finding and counts only new sources', () => {
    let first = record();
    let again = finding({
      finding: 'the export job drops the LAST row',
      evidence: [{ type: 'commit', ref: 'abcdef1' }, { type: 'url', ref: 'https://example.com/run/2' }],
    });
    assert.equal(proposals.record(again, agent).duplicate, true);
    proposals.record(again, agent);
    assert.equal(proposals.list(owner).items.length, 1);
    let kept = item(first.id);
    assert.equal(kept.evidence.length, 2);
    assert.equal(kept.repeats, 2);
    assert.equal(kept.revision, 1);
    record({ projectId: 'blog' });
    assert.equal(proposals.list(owner).items.length, 2);
  });

  it('keeps a rejected idea rejected when it comes back', () => {
    let first = record();
    proposals.decide({ ...first, decision: 'reject', reason: 'Not worth it.' }, owner);
    let again = proposals.record(finding({ evidence: [{ type: 'commit', ref: 'abcdef2' }] }), agent);
    assert.equal(again.item.id, first.id);
    assert.equal(again.item.state, 'rejected');
  });

  it('refuses an item without a checkable source or with a Google file link', () => {
    let refusal = values => proposals.record(finding(values), agent).error;
    assert.equal(refusal({ evidence: [] }), 'source_required');
    assert.equal(refusal({ evidence: [{ type: 'run', ref: 'missing' }] }), 'invalid_source');
    assert.equal(refusal({ evidence: [{ type: 'url', ref: 'javascript:1' }] }), 'invalid_source');
    let link = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit';
    assert.equal(refusal({ proposedChange: `Follow ${link}` }), 'google_link');
  });

  it('creates one task in the right project for two simultaneous approvals and a retry', async () => {
    let target = record({ projectId: 'blog' });
    let other = record();
    let answers = await Promise.all([approve(target), approve(target)]);
    answers.push(await approve(target));
    let ids = answers.map(({ results }) => results[0].taskCardId);
    assert.equal(new Set(ids).size, 1);
    let cards = workCards();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].id, ids[0]);
    assert.equal(cards[0].projectId, 'blog');
    assert.deepEqual(cards[0].acceptanceCriteria, target.acceptanceCriteria);
    assert.equal(runs().length, 1);
    assert.equal(item(target.id).state, 'approved');
    assert.equal(item(other.id).state, 'open');
    assert.equal(proposals.revise({ ...target, patch: { finding: 'Other' } }, agent).error, 'locked');
  });

  it('approves several items in one step', async () => {
    let [first, second, third] = ['One', 'Two', 'Three'].map(name => record({ finding: name }));
    let { results } = await approve(first, second);
    assert.deepEqual(results.map(result => result.ok), [true, true]);
    assert.equal(workCards().length, 2);
    assert.equal(item(third.id).state, 'open');
  });

  it('keeps the project when MAIN takes the root tasks', async () => {
    board.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { coordinator: 'main' } } }, owner);
    await approve(record());
    let [card] = workCards();
    assert.equal(card.projectId, 'shop');
    assert.equal(card.metadata.mainRequest, undefined);
    assert.equal(runs().length, 1);
  });

  it('finishes an approval that a crash left without its card', async () => {
    let target = record();
    let stored = board.sg.get(`improvementProposals/${target.id}`);
    let task = {
      cardId: `${target.id}-task-1`,
      projectId: 'shop',
      revision: 1,
      status: 'reserved',
      approvedBy: 'local-human',
      approvedAt: 1,
      settledAt: null,
      reason: null,
    };
    board.sg.commit([{
      op: 'set',
      path: `improvementProposals/${target.id}`,
      value: { ...stored, state: 'approved', tasks: [task] },
    }], 'test');
    await board.sg.flushChatWrites();
    board.sg.flush();
    open({ restart: true });
    let { results: [retry] } = await approve(target);
    assert.equal(retry.taskCardId, task.cardId);
    await board.service.reconcileTick.tickOnce();
    assert.deepEqual(workCards().map(card => card.id), [task.cardId]);
    assert.equal(item(target.id).tasks[0].status, 'created');
  });

  it('creates nothing for an outdated revision and answers with the new text', async () => {
    let seen = record();
    proposals.revise({ ...seen, patch: { proposedChange: 'Rewrite the exporter.' } }, agent);
    let { results: [answer] } = await approve(seen);
    assert.equal(answer.error, 'stale_revision');
    assert.equal(answer.item.proposedChange, 'Rewrite the exporter.');
    assert.deepEqual(workCards(), []);
    assert.equal(item(seen.id).state, 'open');
  });

  it('refuses an approval without a registered project or acceptance criteria', async () => {
    let unknown = record({ projectId: 'nowhere' });
    let bare = record({ acceptanceCriteria: [] });
    let { results } = await approve(unknown, bare);
    assert.deepEqual(results.map(result => result.error), ['project_required', 'criteria_required']);
    assert.deepEqual(workCards(), []);
  });

  it('creates no task when an item is deferred, rejected or reopened', async () => {
    let [first, second] = ['One', 'Two'].map(name => record({ finding: name }));
    assert.equal(proposals.decide({ ...first, decision: 'defer' }, owner).item.state, 'deferred');
    assert.equal(proposals.decide({ ...second, decision: 'reject' }, owner).item.state, 'rejected');
    assert.equal((await approve(first)).results[0].error, 'wrong_state');
    assert.equal(proposals.decide({ ...second, decision: 'reopen' }, owner).item.state, 'open');
    await board.service.reconcileTick.tickOnce();
    assert.deepEqual(workCards(), []);
    assert.deepEqual(runs(), []);
  });

  it('takes decisions only from the owner', async () => {
    let target = record();
    for (let context of [agent, daemon, mcp]) {
      let { results: [answer] } = await proposals.approve({ items: [target] }, context);
      assert.equal(answer.error, 'not_allowed');
      assert.equal(proposals.decide({ ...target, decision: 'reject' }, context).error, 'not_allowed');
    }
    assert.deepEqual(workCards(), []);
    assert.equal(item(target.id).state, 'open');
  });

  it('marks an item done only when the task and its children are done', async () => {
    let target = record();
    let { results: [{ taskCardId }] } = await approve(target);
    board.service.createOrUpdateCard({ id: 'child', title: 'Child', columnId: 'backlog', parentCardId: taskCardId }, owner.principal);
    closeTask(taskCardId, 'done');
    assert.equal(item(target.id).state, 'approved');
    closeTask('child', 'done');
    assert.equal(item(target.id).state, 'done');
  });

  it('returns the item of a failed task to review and restarts nothing without a new approval', async () => {
    let target = record();
    let { results: [{ taskCardId }] } = await approve(target);
    let startedRuns = runs().length;
    closeTask(taskCardId, 'rejected', 'The approach does not work.');
    await board.service.improvementProposals.reconcile();
    let returned = item(target.id);
    assert.equal(returned.state, 'needs_review');
    assert.equal(returned.tasks[0].status, 'failed');
    assert.equal(returned.tasks[0].reason, 'The approach does not work.');
    let { results: [late] } = await approve(target);
    assert.equal(late.error, 'stale_revision');
    assert.equal(workCards().length, 1);
    assert.equal(runs().length, startedRuns);
    let { results: [again] } = await approve(returned);
    assert.equal(again.taskCardId, `${target.id}-task-2`);
    assert.equal(workCards().length, 2);
  });
});

describe('improvement proposal routes', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proposals-'));
    delegated = [];
    open();
    board.sg.commit([{ op: 'set', path: 'projects/shop', value: { id: 'shop', name: 'shop' } }], 'test');
  });

  afterEach(async () => {
    await closeTestBoard(board, tmpDir);
  });

  async function call(route, body, { headers = {}, remoteAddress = '127.0.0.1' } = {}) {
    let req = Object.assign(new EventEmitter(), { url: route.split(' ')[1], headers, socket: { remoteAddress } });
    let answer = {};
    let res = {
      writeHead: (status) => { answer.status = status; },
      end: (text) => { answer.body = JSON.parse(text); },
    };
    process.nextTick(() => {
      req.emit('data', JSON.stringify(body ?? {}));
      req.emit('end');
    });
    await createWorkflowBoardRoutes({ workflowService: board.service })[route](req, res);
    return answer;
  }

  it('takes decisions from the owner page only', async () => {
    let target = record();
    let body = { items: [{ id: target.id, revision: 1 }] };
    let page = { headers: { 'sec-fetch-site': 'same-origin' } };
    let route = 'POST /api/workflow-board/proposals/approve';
    assert.equal((await call(route, body)).status, 403);
    assert.equal((await call(route, body, { ...page, remoteAddress: '10.0.0.9' })).status, 403);
    assert.deepEqual(workCards(), []);
    assert.equal((await call(route, body, page)).body.results[0].ok, true);
    assert.equal(workCards().length, 1);
    let list = await call('GET /api/workflow-board/proposals');
    assert.equal(list.body.items[0].state, 'approved');
  });
});
