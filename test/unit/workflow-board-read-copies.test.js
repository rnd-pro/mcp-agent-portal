import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

const CARD_ID = 'read-copy-card';
const RUN_ID = 'read-copy-run';
const TRANSITION_ID = 'read-copy-event';

describe('workflow board answers never change the stored cards, runs or transitions', () => {
  let tmpDir;
  let sg;
  let service;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-read-copies-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let now = 1000;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${now++}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${CARD_ID}`,
        value: {
          schema: 'workflow-card/v2',
          id: CARD_ID,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          title: 'Read copy card',
          body: 'original body',
          columnId: 'ready',
          projectId: 'project-read-copy',
          domain: 'backend',
          owner: 'orchestrator',
          assignedAgent: 'backend-engineer',
          acceptanceCriteria: ['keep stored'],
          entityRefs: { goalId: 'goal-read-copy', chatId: null, taskIds: [] },
          dependsOn: [],
          blockers: [],
          recoveryFlags: [],
          checks: {},
          lifecycle: 'idle',
          metadata: { nested: { label: 'original' } },
          createdAt: 1000,
          updatedAt: 2000,
          updatedBy: 'test',
          version: 1,
        },
      },
      {
        op: 'set',
        path: `workflowRuns/${RUN_ID}`,
        value: {
          schema: 'workflow-run/v1',
          id: RUN_ID,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: CARD_ID,
          status: 'completed',
          taskIds: ['task-a'],
          startedAt: 3000,
          updatedAt: 4000,
          completedAt: 5000,
          tokens: 7,
        },
      },
      {
        op: 'set',
        path: `workflowTransitions/${TRANSITION_ID}`,
        value: {
          schema: 'workflow-transition/v1',
          id: TRANSITION_ID,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: CARD_ID,
          eventType: 'transition',
          fromColumnId: 'ready',
          toColumnId: 'ready',
          actor: 'test',
          status: 'accepted',
          reason: 'original reason',
          sideEffects: [{ type: 'fixture', index: 1 }],
          createdAt: 6000,
        },
      },
    ], 'test:read-copies');
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function storedSnapshot() {
    return JSON.stringify({
      card: sg.get(`workflowCards/${CARD_ID}`),
      run: sg.get(`workflowRuns/${RUN_ID}`),
      transition: sg.get(`workflowTransitions/${TRANSITION_ID}`),
    });
  }

  function changeEverything(answer) {
    let card = answer.columns.flatMap(column => column.cards).find(item => item.id === CARD_ID);
    assert.ok(card, 'the answer carries the card');
    card.title = 'changed by reader';
    card.metadata.nested.label = 'changed by reader';
    card.acceptanceCriteria.push('changed by reader');
    card.runs.forEach(run => {
      run.status = 'changed by reader';
      run.taskIds.push('changed by reader');
    });
    card.events?.forEach(event => {
      event.reason = 'changed by reader';
      event.sideEffects.push({ type: 'changed' });
    });
  }

  it('a full projection changed by its reader leaves the stored card, run and transition unchanged', () => {
    let before = storedSnapshot();
    let answer = service.getBoardProjection({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      includeCards: true,
      includeEvents: true,
      eventLimit: 100,
    });
    changeEverything(answer);
    assert.equal(storedSnapshot(), before);
  });

  it('a regular board answer changed by its reader leaves the stored records unchanged', () => {
    let before = storedSnapshot();
    let answer = service.getWorkspaceBoard({ boardId: DEFAULT_WORKFLOW_BOARD_ID });
    let card = answer.columns.flatMap(column => column.cards).find(item => item.id === CARD_ID);
    assert.ok(card, 'the answer carries the card');
    card.title = 'changed by reader';
    card.runs.forEach(run => { run.status = 'changed by reader'; });
    assert.equal(storedSnapshot(), before);
  });

  it('a transition returned by listEvents changed by its reader leaves the stored transition unchanged', () => {
    let before = storedSnapshot();
    let events = service.listEvents({ boardId: DEFAULT_WORKFLOW_BOARD_ID, limit: 10 });
    assert.ok(events.some(event => event.id === TRANSITION_ID), 'the listing carries the transition');
    for (let event of events) {
      event.reason = 'changed by reader';
      event.sideEffects.push({ type: 'changed' });
    }
    assert.equal(storedSnapshot(), before);
  });

  it('a compact answer changed by its reader leaves the stored run and transition unchanged', () => {
    let before = storedSnapshot();
    let answer = service.getBoardProjection({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      compact: true,
      includeCards: false,
      includeEvents: true,
      eventLimit: 100,
    });
    let text = JSON.stringify(answer);
    assert.equal(text.includes('original reason'), true);
    for (let event of answer.latestEvents ?? answer.events ?? []) {
      event.reason = 'changed by reader';
      event.sideEffects?.push({ type: 'changed' });
    }
    assert.equal(storedSnapshot(), before);
  });

  it('a second answer read after the change shows the stored values', () => {
    let first = service.getBoardProjection({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      includeCards: true,
      includeEvents: true,
      eventLimit: 100,
    });
    changeEverything(first);
    let second = JSON.stringify(service.getBoardProjection({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      includeCards: true,
      includeEvents: true,
      eventLimit: 100,
    }));
    assert.equal(second.includes('changed by reader'), false);
    assert.equal(second.includes('original reason'), true);
  });
});

describe('the regular recovery check reads cards and runs without changing the stored records', () => {
  const FLAGGED_CARD_ID = 'recovery-read-flagged';
  const CLEAR_CARD_ID = 'recovery-read-clear';
  const DISCUSSION_CARD = 'improvement-proposals';
  let tmpDir;
  let sg;
  let service;

  function card(id, columnId, extra = {}) {
    return {
      schema: 'workflow-card/v2',
      id,
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      title: id,
      body: 'original body',
      columnId,
      projectId: 'project-recovery-read',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      acceptanceCriteria: ['keep stored'],
      entityRefs: { goalId: 'goal-recovery-read', chatId: null, taskIds: [] },
      dependsOn: [],
      blockers: [],
      recoveryFlags: [],
      checks: {},
      lifecycle: 'idle',
      metadata: { nested: { label: 'original' } },
      createdAt: 1000,
      updatedAt: 2000,
      updatedBy: 'test',
      version: 1,
      ...extra,
    };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-recovery-read-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let clock = 1000;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${clock++}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    sg.commit([
      { op: 'set', path: `workflowCards/${CLEAR_CARD_ID}`, value: card(CLEAR_CARD_ID, 'in-progress') },
      { op: 'set', path: `workflowCards/${FLAGGED_CARD_ID}`, value: card(FLAGGED_CARD_ID, 'in-progress') },
      {
        op: 'set',
        path: `workflowRuns/${FLAGGED_CARD_ID}-run`,
        value: {
          schema: 'workflow-run/v1',
          id: `${FLAGGED_CARD_ID}-run`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: FLAGGED_CARD_ID,
          status: 'lost',
          taskIds: [],
          startedAt: 3000,
          updatedAt: 4000,
          tokens: 1,
        },
      },
    ], 'test:recovery-read');
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a check with no flagged card returns an empty list without reading card projections', () => {
    sg.commit([{ op: 'set', path: `workflowRuns/${FLAGGED_CARD_ID}-run`, value: { ...sg.get(`workflowRuns/${FLAGGED_CARD_ID}-run`), status: 'completed' } }], 'test:clear-run');
    let state = service.getRecoveryState({ projectId: 'project-recovery-read' });
    assert.deepEqual(state.cards, []);
    assert.equal(state.summary.needsAudit, 0);
    assert.deepEqual(state.activeColumnIds.includes('in-progress'), true);
    assert.deepEqual(state.scope, { projectId: 'project-recovery-read', goalId: null, chatId: null });
  });

  it('a flagged card is returned with its runs, lease and checks, and changing it leaves the stored records unchanged', () => {
    let before = JSON.stringify({
      card: sg.get(`workflowCards/${FLAGGED_CARD_ID}`),
      run: sg.get(`workflowRuns/${FLAGGED_CARD_ID}-run`),
    });
    let state = service.getRecoveryState({ projectId: 'project-recovery-read' });
    assert.equal(state.cards.length, 1);
    let [flagged] = state.cards;
    assert.equal(flagged.id, FLAGGED_CARD_ID);
    assert.deepEqual(flagged.recoveryFlags, ['needs_audit']);
    assert.equal(flagged.runs[0].id, `${FLAGGED_CARD_ID}-run`);
    assert.equal(state.summary.needsAudit, 1);
    flagged.title = 'changed by reader';
    flagged.runs[0].status = 'changed by reader';
    flagged.recoveryFlags.push('blocked');
    assert.equal(JSON.stringify({
      card: sg.get(`workflowCards/${FLAGGED_CARD_ID}`),
      run: sg.get(`workflowRuns/${FLAGGED_CARD_ID}-run`),
    }), before);
  });

  it('a regular check keeps the same flags and records for a scoped board with internal and discussion cards', () => {
    sg.commit([
      { op: 'set', path: `workflowCards/${DISCUSSION_CARD}`, value: card(DISCUSSION_CARD, 'in-progress', { projectId: 'project-recovery-read' }) },
      { op: 'set', path: 'workflowLeases/' + CLEAR_CARD_ID, value: { leaseExpiresAt: 1 } },
      { op: 'set', path: `workflowCards/outside-scope`, value: card('outside-scope', 'in-progress', { projectId: 'other-project' }) },
    ], 'test:scope');
    let result = service.reconcileWorkflowRecovery({ boardId: DEFAULT_WORKFLOW_BOARD_ID, projectId: 'project-recovery-read' });
    return result.then(outcome => {
      let touched = outcome.reconciled.map(item => item.card.id).sort();
      assert.deepEqual(touched, [CLEAR_CARD_ID, FLAGGED_CARD_ID]);
      assert.deepEqual(sg.get(`workflowCards/${CLEAR_CARD_ID}`).recoveryFlags.sort(), ['needs_resume']);
      assert.deepEqual(sg.get(`workflowCards/${FLAGGED_CARD_ID}`).recoveryFlags.sort(), ['needs_audit', 'needs_resume']);
      assert.deepEqual(sg.get(`workflowCards/${DISCUSSION_CARD}`).recoveryFlags, []);
      assert.deepEqual(sg.get('workflowCards/outside-scope').recoveryFlags, []);
    });
  });
});

describe('the regular check reads a card runs in start order, whatever order they are stored in', () => {
  const ORDER_CARD_ID = 'order-card';
  let tmpDir;
  let sg;
  let service;

  function orderCard() {
    return {
      schema: 'workflow-card/v2',
      id: ORDER_CARD_ID,
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      title: 'Order card',
      body: '',
      columnId: 'in-progress',
      projectId: 'project-order',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      acceptanceCriteria: [],
      entityRefs: { goalId: null, chatId: null, taskIds: [] },
      dependsOn: [],
      blockers: [],
      recoveryFlags: [],
      checks: {},
      lifecycle: 'idle',
      metadata: {},
      createdAt: 1000,
      updatedAt: 2000,
      updatedBy: 'test',
      version: 1,
    };
  }

  function orderRun(id, status, startedAt, extra = {}) {
    return {
      op: 'set',
      path: `workflowRuns/${id}`,
      value: {
        schema: 'workflow-run/v1',
        id,
        boardId: DEFAULT_WORKFLOW_BOARD_ID,
        cardId: ORDER_CARD_ID,
        status,
        taskIds: [],
        startedAt,
        updatedAt: startedAt,
        ...extra,
      },
    };
  }

  function flagsOf(cardId) {
    return [...sg.get(`workflowCards/${cardId}`).recoveryFlags].sort();
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-run-order-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let clock = 1000;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${clock++}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('an expired lease stays flagged across repeated checks when the latest started run is still running', async () => {
    sg.commit([
      { op: 'set', path: `workflowCards/${ORDER_CARD_ID}`, value: orderCard() },
      { op: 'set', path: `workflowLeases/${ORDER_CARD_ID}`, value: { leaseExpiresAt: 1 } },
      orderRun('run-running', 'running', 4000),
      orderRun('run-lost', 'lost', 2000),
      orderRun('run-completed', 'completed', 3000),
    ], 'test:order-lease');
    let options = { boardId: DEFAULT_WORKFLOW_BOARD_ID };
    await service.reconcileWorkflowRecovery(options);
    assert.deepEqual(flagsOf(ORDER_CARD_ID), ['needs_audit', 'needs_resume']);
    await service.reconcileWorkflowRecovery(options);
    assert.deepEqual(flagsOf(ORDER_CARD_ID), ['needs_audit', 'needs_resume']);
  });

  it('the recovery record points at the chat of the newest started run, not of the last stored one', async () => {
    sg.commit([
      { op: 'set', path: `workflowCards/${ORDER_CARD_ID}`, value: orderCard() },
      orderRun('chat-new', 'completed', 5000, { sessionChatId: 'session-new' }),
      orderRun('chat-old', 'lost', 3000, { sessionChatId: 'session-old' }),
    ], 'test:order-chat');
    let outcome = await service.reconcileWorkflowRecovery({ boardId: DEFAULT_WORKFLOW_BOARD_ID });
    let record = outcome.reconciled.find(item => item.card.id === ORDER_CARD_ID).run;
    assert.equal(record.sessionChatId, 'session-new');
    assert.deepEqual(flagsOf(ORDER_CARD_ID), ['needs_audit']);
  });
});
