import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { ANSWER_TURN_SEPARATOR } from '../../src/node/run-answer-turns.js';
import { closeTestBoard, openTestBoard, plantCard } from './support/workflow-board-fixture.js';

// An orchestrator turn can end `completed` in Agent Pool while its final text reports a blocked result. That turn
// keeps its hold with the wait reason, its card stays in place, and it never starts an execute run. Only the run's
// own final answer counts, and only its last WORKFLOW_RESULT line that starts a line decides.
describe('a completed orchestrator turn that reports a blocked result', () => {
  let tmpDir;
  let board;
  let delegations;

  function plantHeldCard(id, messages) {
    plantCard(board.service, id, 'in-progress', 'orchestrator');
    let card = board.service.getCard(id);
    let chat = board.sg.createChat({
      name: `orchestrator ${id}`,
    });
    for (let message of messages) {
      board.sg.appendChatMessage(chat.id, {
        role: 'agent',
        taskId: message.taskId,
        text: message.text,
      });
    }
    board.sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          lifecycle: 'idle',
          metadata: {
            ...card.metadata,
            commitDecisionPending: {
              runId: `run-${id}-audit`,
              at: 900,
              owner: 'orchestrator',
            },
          },
        },
      },
      {
        op: 'set',
        path: `workflowRuns/run-${id}-orchestrator`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${id}-orchestrator`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          status: 'running',
          taskIds: [
            `task-${id}`,
          ],
          chatId: chat.id,
          startedAt: 950,
          updatedAt: 960,
        },
      },
    ], 'test:plant-held-card');
  }

  function plantOwnAnswer(id, text) {
    plantHeldCard(id, [
      {
        taskId: `task-${id}`,
        text,
      },
    ]);
  }

  function reconcileCompletedTurn(id) {
    let completed = new Map([
      [
        `task-${id}`,
        {
          id: `task-${id}`,
          status: 'done',
          updatedAt: 970,
        },
      ],
    ]);
    return board.service.reconcileWorkflowRuntimeTasks({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }, completed, {
      drive: true,
    });
  }

  function runsOf(id) {
    return Object.values(board.sg.get('workflowRuns') ?? {}).filter(run => run.cardId === id);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'completed-blocked-turn-'));
    delegations = [];
    board = openTestBoard(tmpDir, {
      onDelegate: args => delegations.push(args),
    });
  });

  afterEach(async () => {
    await closeTestBoard(board, tmpDir);
  });

  it('keeps the hold, records needs_decision and starts no run when the completed turn says blocked', async () => {
    let id = 'completed-blocked';
    plantOwnAnswer(id, 'The orchestrator turn is blocked.\n\nWORKFLOW_RESULT: blocked\nESCALATION_KIND: rework\nESCALATION_DETAIL: the change needs another pass');
    let runsBefore = runsOf(id).length;

    await reconcileCompletedTurn(id);

    let card = board.service.getCard(id);
    assert.equal(card.metadata.commitDecisionPending?.runId, `run-${id}-audit`, 'the hold is kept');
    assert.equal(card.metadata.escalation?.lastEscalation?.kind, 'needs_decision');
    assert.equal(card.columnId, 'in-progress', 'the card stays in place');
    assert.equal(runsOf(id).length, runsBefore, 'no execute run starts on the audited change');
    assert.equal(delegations.length, 0);
  });

  it('keeps the blocked report when a finished background task added a closing remark', async () => {
    let id = 'completed-blocked-remark';
    plantHeldCard(id, [
      {
        taskId: 'task-of-an-earlier-run',
        text: 'WORKFLOW_RESULT: blocked\nESCALATION_DETAIL: an earlier run waited for a key',
      },
      {
        taskId: `task-${id}`,
        text: [
          'WORKFLOW_RESULT: completed\nESCALATION_DETAIL: an interim turn',
          'WORKFLOW_RESULT: blocked\nESCALATION_DETAIL: the lamp needs a new shade',
          'The background task has finished. Nothing new needs action.',
        ].join(`\n\n${ANSWER_TURN_SEPARATOR}\n\n`),
      },
    ]);

    await reconcileCompletedTurn(id);

    assert.equal(board.service.getCard(id).metadata.escalation?.lastEscalation?.detail, 'the lamp needs a new shade');
  });

  it('raises no escalation when the completed turn reports completed', async () => {
    let id = 'completed-clean';
    plantOwnAnswer(id, 'Decision recorded.\n\nWORKFLOW_RESULT: completed');

    await reconcileCompletedTurn(id);

    assert.equal(board.service.getCard(id).metadata.escalation, undefined);
  });

  it('does not hold a completed answer that quotes the blocked marker inside its text', async () => {
    let id = 'completed-quoted';
    plantOwnAnswer(id, 'The finding quotes `WORKFLOW_RESULT: blocked` as a bad example of a report.\n\nWORKFLOW_RESULT: completed');

    await reconcileCompletedTurn(id);

    let card = board.service.getCard(id);
    assert.equal(card.metadata.escalation, undefined, 'a quoted marker is not a result');
    assert.equal(card.metadata.commitDecisionPending?.runId, `run-${id}-audit`);
  });

  it('does not hold a completed run whose own answer is missing when the reused chat ends with a blocked turn', async () => {
    let id = 'completed-no-own-answer';
    plantHeldCard(id, [
      {
        taskId: 'task-earlier-turn',
        text: 'Blocked earlier.\n\nWORKFLOW_RESULT: blocked\nESCALATION_KIND: rework',
      },
    ]);

    await reconcileCompletedTurn(id);

    let card = board.service.getCard(id);
    assert.equal(card.metadata.escalation, undefined, 'another turn of the chat is not this run');
    assert.equal(card.metadata.commitDecisionPending?.runId, `run-${id}-audit`);
  });

  it('holds a completed answer whose last marker line is blocked', async () => {
    let id = 'completed-then-blocked';
    plantOwnAnswer(id, 'Partly done.\n\nWORKFLOW_RESULT: completed\n\nNot finished after all.\nWORKFLOW_RESULT: blocked\nESCALATION_KIND: needs_decision');

    await reconcileCompletedTurn(id);

    let card = board.service.getCard(id);
    assert.equal(card.metadata.escalation?.lastEscalation?.kind, 'needs_decision');
    assert.equal(card.metadata.commitDecisionPending?.runId, `run-${id}-audit`);
  });
});
