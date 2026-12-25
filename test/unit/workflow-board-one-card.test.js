// workflow_board get_board with a card id answers with this card, not with the whole board.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { cardPauses, OWNER_PAUSE_REASON } from '../../src/iso/workflow-card-facts.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { closeBoards, openBoard } from './fixtures/card-ordering-board.js';

describe('get_board with a card id', () => {
  let harness;
  let service;

  beforeEach(() => {
    harness = openBoard();
    service = harness.service;
    for (let id of ['wanted', 'second', 'third']) {
      harness.readyCard(id);
      harness.patchCard(id, {
        projectId: 'shop',
        body: `Text of ${id}. ${'x'.repeat(5_000)}`,
      });
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowRuns/run-${id}`,
          value: {
            id: `run-${id}`,
            cardId: id,
            boardId: harness.board.id,
            status: 'completed',
            roleRouting: {
              stage: 'execute',
            },
            stageIntent: {
              stage: 'execute',
              plan: `Plan of ${id}.`,
            },
            createdAt: 1,
          },
        },
        {
          op: 'set',
          path: `workflowTransitions/event-${id}`,
          value: {
            id: `event-${id}`,
            cardId: id,
            boardId: harness.board.id,
            createdAt: 1,
          },
        },
      ], 'test');
    }
  });

  afterEach(closeBoards);

  function addOtherBoard() {
    harness.sg.commit([{
      op: 'set',
      path: 'workflowBoards/other-board',
      value: {
        ...harness.sg.get(`workflowBoards/${harness.board.id}`),
        id: 'other-board',
      },
    }], 'test');
  }

  async function call(args, context = {}) {
    let answer = await handleWorkflowBoardTool(null, 'workflow_board', {
      action: 'get_board',
      ...args,
    }, 'mcp', {
      workflowService: service,
      context,
    });
    return {
      answer,
      text: answer.content[0].text,
      payload: JSON.parse(answer.content[0].text),
    };
  }

  it('holds the one card with its runs, plan and events, once', async () => {
    let { text, payload } = await call({ cardId: 'wanted' });
    let { projection } = payload.result;
    assert.deepEqual(projection.cards.map(card => card.id), ['wanted']);
    let [card] = projection.cards;
    assert.match(card.body, /^Text of wanted\./);
    assert.equal(card.runs[0].stageIntent.plan, 'Plan of wanted.');
    assert.deepEqual(card.events.map(event => event.id), ['event-wanted']);
    assert.deepEqual(projection.events.map(event => event.id), ['event-wanted']);
    assert.equal(text.split('Text of wanted.').length, 2, 'the card is in the answer once');
    assert.doesNotMatch(text, /Text of (?:second|third)|Plan of (?:second|third)/);
    let whole = (await call({})).payload.result.projection.cards.find(item => item.id === 'wanted');
    assert.deepEqual({ ...card, waiting: null }, { ...whole, waiting: null }, 'the same card as on the board');
  });

  it('holds the card in the compact and in the runtime view too', async () => {
    harness.patchCard('wanted', {
      columnId: 'done',
    });
    for (let args of [{ compact: true }, { view: 'status', includeRuntime: true }, { includeRuntime: true }]) {
      let { text, payload } = await call({ cardId: 'wanted', ...args });
      assert.deepEqual(payload.result.projection.cards.map(card => card.id), ['wanted'], JSON.stringify(args));
      assert.doesNotMatch(text, /"(?:second|third)"/, JSON.stringify(args));
    }
  });

  it('holds the one card in the queue view, and reads it in the process that knows the caller', async () => {
    for (let action of ['get_board', 'queue']) {
      let { payload } = await call({ action, cardId: 'wanted' });
      assert.deepEqual(payload.result.projection.cards.map(card => card.id), ['wanted'], action);
      let answer = await handleWorkflowBoardTool({
        projectRoot: harness.dir,
      }, 'workflow_board', {
        action,
        cardId: 'missing',
      }, 'mcp', {
        stateGraph: harness.sg,
        backendDiscovery: () => assert.fail('a live backend would answer with the whole board'),
      });
      assert.match(answer.content[0].text, /Workflow card not found: missing/, action);
    }
  });

  it('refuses an unknown card and a card outside the named scope or board', async () => {
    addOtherBoard();
    harness.patchCard('third', {
      kind: 'join',
    });
    for (let args of [
      { cardId: 'missing' },
      { cardId: 'third' },
      { cardId: 'missing', projectId: 'shop' },
      { cardId: ' ' },
      { cardId: 'wanted', projectId: 'another-project' },
      { cardId: 'wanted', goalId: 'another-goal' },
      { cardId: 'wanted', chatId: 'another-chat' },
      { cardId: 'wanted', boardId: 'other-board' },
    ]) {
      let { answer, text, payload } = await call(args);
      assert.equal(answer.isError, true, JSON.stringify(args));
      let named = Object.keys(args).length > 1;
      assert.ok(payload.error.endsWith(`Workflow card not found${named ? ' in the named board or scope' : ''}: ${args.cardId.trim() || null}`), payload.error);
      assert.doesNotMatch(text, /Text of/);
    }
  });

  it('finds the card on its own board when no board is named', async () => {
    addOtherBoard();
    harness.patchCard('wanted', {
      boardId: 'other-board',
    });
    let { payload } = await call({ cardId: 'wanted' });
    assert.equal(payload.result.projection.boardId, 'other-board');
    assert.deepEqual(payload.result.projection.cards.map(card => card.id), ['wanted']);
  });

  it('gives the evidence of a card without a project to its running reader only', async () => {
    harness.patchCard('wanted', {
      projectId: null,
    });
    for (let id of ['wanted', 'second']) {
      harness.sg.commit([{
        op: 'set',
        path: `workflowRuns/audit-${id}`,
        value: {
          id: `audit-${id}`,
          cardId: id,
          boardId: harness.board.id,
          status: 'running',
          taskIds: [`task-${id}`],
          roleRouting: {
            stage: 'audit',
            agent: 'code-reviewer',
          },
          createdAt: 2,
        },
      }], 'test');
    }
    let evidence = async (cardId, verifiedSlug, verifiedTaskId, args = {}) => (await call({
      cardId,
      ...args,
    }, {
      verifiedSlug,
      verifiedTaskId,
    })).payload.result.executionEvidence;
    assert.equal((await evidence('wanted', 'code-reviewer', 'task-wanted')).cardId, 'wanted');
    assert.equal(await evidence('wanted', 'code-reviewer', 'task-second'), undefined, 'the run of another card');
    assert.equal(await evidence('wanted', 'backend-engineer', 'task-wanted'), undefined, 'another role');
    assert.equal(await evidence('wanted', undefined, undefined), undefined, 'no verified caller');
    assert.equal(await evidence('second', 'code-reviewer', 'task-second'), undefined, 'a card with a project that is not named');
    assert.equal((await evidence('second', 'code-reviewer', 'task-second', { projectId: 'shop' })).cardId, 'second');
  });

  it('gives every kind of card as the whole board gives it, in the full, compact and runtime view', async () => {
    let fixed = openBoard({
      now: () => 50_000,
    });
    let ids = ['parent', 'child', 'upstream', 'dependent', 'blocked', 'paused', 'below-paused', 'running', 'done', 'rejected'];
    for (let id of ids) fixed.readyCard(id);
    fixed.patchCard('child', {
      parentCardId: 'parent',
    }, {
      rootCardId: 'parent',
    });
    fixed.patchCard('dependent', {
      lifecycle: 'blocked',
      dependsOn: [{
        cardId: 'upstream',
        requiredGate: 'done',
      }],
    });
    fixed.patchCard('blocked', {
      blockers: ['No access'],
      recoveryFlags: ['stale'],
      columnId: 'needs-decision',
    });
    fixed.patchCard('paused', {
      blockers: [OWNER_PAUSE_REASON],
    }, {
      pauseReasons: [OWNER_PAUSE_REASON],
    });
    fixed.patchCard('below-paused', {
      parentCardId: 'paused',
    }, {
      rootCardId: 'paused',
    });
    for (let id of ['done', 'rejected']) {
      fixed.patchCard(id, {
        columnId: id,
      });
    }
    fixed.sg.commit(ids.flatMap((id, index) => [
      {
        op: 'set',
        path: `workflowRuns/run-${id}`,
        value: {
          id: `run-${id}`,
          cardId: id,
          boardId: fixed.board.id,
          status: id === 'running' ? 'running' : 'completed',
          taskIds: [],
          createdAt: index + 1,
        },
      },
      {
        op: 'set',
        path: `workflowTransitions/event-${id}`,
        value: {
          id: `event-${id}`,
          cardId: id,
          boardId: fixed.board.id,
          status: 'accepted',
          fromColumnId: 'ready',
          toColumnId: fixed.card(id).columnId,
          createdAt: 60_000 + index,
        },
      },
    ]), 'test');
    let read = async args => JSON.parse(JSON.stringify((await fixed.service.getWorkflowBoard(args)).projection));
    for (let view of [{ includeEvents: true }, { compact: true }, { includeRuntime: true }, { compact: true, includeRuntime: true }]) {
      let whole = await read(view);
      for (let cardId of ids) {
        let one = await read({
          ...view,
          cardId,
        });
        let label = `${cardId} ${JSON.stringify(view)}`;
        // In the compact view the active and blocked cards and the activity are those of the card.
        let ofTheCard = ['activeCards', 'blockedCards', 'activity'];
        let { cards, events, columns, scope, ...rest } = one;
        assert.deepEqual(cards.map(card => card.id), [cardId], label);
        assert.deepEqual(scope, {
          ...whole.scope,
          cardId,
        }, label);
        // The compact board leaves closed cards out.
        let same = whole.cards.find(card => card.id === cardId);
        assert.ok(same || (view.compact && ['done', 'rejected'].includes(cardId)), label);
        if (same) assert.deepEqual(cards[0], same, label);
        assert.deepEqual(columns, whole.columns.map(({ cards: _cards, ...column }) => column), label);
        assert.deepEqual(events, whole.events.filter(event => event.cardId === cardId), label);
        for (let [key, value] of Object.entries(rest)) {
          if (!ofTheCard.includes(key)) assert.deepEqual(value, whole[key], `${label} ${key}`);
        }
      }
    }
    let full = (await read({})).cards;
    let card = id => full.find(item => item.id === id);
    assert.deepEqual(card('parent').childCardIds, ['child']);
    assert.equal(card('dependent').waiting.reason, 'dependency');
    assert.equal(cardPauses(card('paused')).length, 1);
    assert.equal(card('done').terminal && card('rejected').terminal, true);
    await assert.rejects(read({
      cardId: 'unknown',
    }), /Workflow card not found: unknown/);
  });

  it('copies the runs and derives the facts of that card only', async () => {
    let reads = {
      wanted: 0,
      second: 0,
      third: 0,
    };
    // Both the copy of a run and the usage facts of its card read this field.
    for (let id of Object.keys(reads)) {
      Object.defineProperty(harness.sg.get(`workflowRuns/run-${id}`), 'usage', {
        enumerable: true,
        get() {
          reads[id]++;
          return null;
        },
      });
    }
    for (let args of [{}, { compact: true }, { includeRuntime: true }]) {
      await call({ cardId: 'wanted', ...args });
      assert.ok(reads.wanted > 0, JSON.stringify(args));
      assert.deepEqual([reads.second, reads.third], [0, 0], JSON.stringify(args));
    }
    await call({});
    assert.ok(reads.second > 0 && reads.third > 0, 'the whole board derives every card');
  });

  it('leaves the answer without a card id as it was', async () => {
    let { projection } = (await call({ projectId: 'shop' })).payload.result;
    assert.deepEqual(projection.cards.map(card => card.id).sort(), ['second', 'third', 'wanted']);
    assert.equal(projection.columns.flatMap(column => column.cards).length, 3);
    assert.equal('cardId' in projection.scope, false);
  });

  it('is the call a prompt names, also for a card without a project', async () => {
    harness.patchCard('wanted', {
      projectId: null,
    });
    for (let [stage, hint] of [['audit', /get_board for cardId=wanted before/], ['orchestrate', /get_board with boardId=[\w-]+, cardId=wanted before/]]) {
      let prompt = await service.prepareWorkItemPrompt(service.getCard('wanted'), {
        stage,
      });
      assert.match(prompt, hint, stage);
    }
  });
});
