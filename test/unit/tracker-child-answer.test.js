// The owner answers on the tracker row; the question may come from a card below the card of the row.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { HUMAN } from './fixtures/card-ordering-board.js';
import { ownerGuidanceText, repliesBlock } from '../../src/node/orchestration/card-replies.js';
import { createWriteCheck } from '../../src/node/tracker-queue/row-check.js';
import { WriteUnconfirmedError } from '../../src/node/tracker-queue/task-sources.js';
import { agentPrincipal } from '../../src/node/server/principal.js';

const ROOT = 'tracker-t-1';
const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};

describe('an owner answer for a card below the card of the row', () => {
  let harness;
  let harnessOptions = {};

  afterEach(async () => {
    await harness.close();
    harness.remove();
    harnessOptions = {};
  });

  let card = id => harness.service.getCard(id);
  let repliesTo = id => (card(id).metadata.returns ?? []).filter(item => item.payload?.commentId);

  function setCard(id, patch) {
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...harness.sg.get(`workflowCards/${id}`),
          ...patch,
        },
      },
    ], 'test');
  }

  async function tick() {
    await harness.service.reconcileWorkflowEscalations({
      boardId: harness.board.id,
    });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  // Children whose own orchestrator turn ended with a question to the owner.
  async function childrenAsk(...ids) {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Feature',
          description: 'Build it.',
          notes: '',
        },
      ],
      contextFields: ['notes'],
      ...harnessOptions,
    });
    useMainCoordinator(harness, 'shop');
    await harness.poll();
    await harness.service.decomposeWorkItem({
      cardId: ROOT,
      childColumnId: 'ready',
      childItems: ids.map(id => ({
        id,
        title: `Child ${id}`,
        projectId: 'shop',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
      })),
    }, AGENT);
    await harness.finish(ROOT, `WAIT_FOR: ${ids.join(', ')} | the children\nWORKFLOW_RESULT: completed`);
    for (let id of ids) {
      await tick();
      await harness.finish(id, `ESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which template for ${id}?\nWORKFLOW_RESULT: needs_human`);
      assert.equal(harness.service.cardWaiting(id)?.reason, 'human');
    }
    // MAIN sees the returns of its children and has nothing else to do.
    for (let id of ids) {
      await tick();
      if (harness.runOf(ROOT).status !== 'running') break;
      await harness.finish(ROOT, `WAIT_FOR: ${id} | the owner\nWORKFLOW_RESULT: completed`);
    }
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Waiting for user');
  }

  async function answer(patch) {
    harness.editRow('T-1', patch);
    return harness.settle();
  }

  it('gives the text of the row to the only card that asks, with its source, and wakes it once', async () => {
    await childrenAsk('kid');
    let runs = harness.service.getRunsForCard('kid').length;
    let answered = await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual(answered.events.map(item => item.kind), ['owner_response']);

    let { humanAnswer, escalation } = card('kid').metadata;
    assert.equal(humanAnswer.answer, 'Tracker owner response on row 1 (revision 2): the task was updated (notes).\n'
      + 'New since the question was shown:\n- Use the 2026 template.\n\n'
      + 'The whole row as it is now, older text included:\nnotes: Use the 2026 template.\ndescription: Build it.\ntitle: Feature');
    assert.match(humanAnswer.source, /^tracker:.*#row1@rev2$/);
    assert.equal(escalation, undefined, 'the question is answered');
    assert.match(card(ROOT).metadata.humanAnswer.answer, /\n\nThe host gave this answer to the cards that asked: kid \("Child kid"\)[^]*\n\nThe whole row as it is now[^]*\nnotes: Use the 2026 template\.\n/);

    await harness.settle();
    assert.equal(repliesTo('kid').length, 1);
    await tick();
    assert.equal(harness.service.getRunsForCard('kid').length, runs + 1, 'the child continues');
  });

  it('shows the new lines of a row that is longer than a prompt shows of one reply', async () => {
    await childrenAsk('kid', 'other');
    let older = Array.from({ length: 600 }, (_, index) => `Earlier note ${index}: keep the layout as it is.`).join('\n');
    assert.ok(older.length > 20_000);
    await answer({
      notes: older,
      description: 'Build it.\nChild kid: Use the 2026 template.',
    });
    // The second answer comes on a row that is long already.
    await answer({
      description: 'Build it.\nChild kid: Use the 2026 template.\nChild other: Use the blue template.',
    });
    let events = () => Object.values(harness.sg.get('workflowTransitions'));
    let expected = /^[^\n]*\n<<<\nTracker owner response on row 1 [^\n]*\nNew since the question was shown:\n[^]*- Child other: Use the blue template\.\n/m;
    assert.ok(answerOf('other').length > 20_000);
    assert.match(repliesBlock(card('other'), []), expected);
    assert.match(ownerGuidanceText(card('other'), events), expected);
    assert.match(repliesBlock(card(ROOT), []), /The host gave this answer to the cards that asked: kid [^]*still wait for the owner: other /);
  });

  it('gives a repeated event to no card twice', async () => {
    await childrenAsk('kid');
    let task = {
      taskId: 'T-1',
      rowKey: '1',
      title: 'Feature',
      status: 'In progress',
      fields: harness.row('T-1'),
    };
    let event = {
      kind: 'owner_response',
      key: 'T-1:owner_response:1:in progress:1',
      revision: 1,
      status: 'In progress',
    };
    await harness.dispatcher.applyEvent(ROOT, task, event);
    // The process ended before the journal recorded the event.
    let record = harness.service.orchestration.journalEvent;
    harness.service.orchestration.journalEvent = () => null;
    await harness.dispatcher.applyEvent(ROOT, task, event);
    harness.service.orchestration.journalEvent = record;
    assert.equal(repliesTo('kid').length, 1);
    assert.equal(repliesTo(ROOT).length, 1);
  });

  it('gives the answer to the card of the row alone when several cards ask, and names them', async () => {
    await childrenAsk('kid', 'other');
    await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual([...repliesTo('kid'), ...repliesTo('other')], []);
    assert.match(card(ROOT).metadata.humanAnswer.answer, /These cards below still wait for the owner: kid \("Child kid"\), other \("Child other"\)\./);
  });

  it('gives the answer to the card the owner names by title or id, and to no other', async () => {
    await childrenAsk('kid', 'other');
    await answer({
      notes: 'child OTHER: Use the 2026 template.',
    });
    assert.deepEqual(repliesTo('kid'), []);
    assert.equal(repliesTo('other').length, 1);
    assert.match(card(ROOT).metadata.humanAnswer.answer, /still wait for the owner: kid \("Child kid"\)\./);
    await answer({
      notes: 'child OTHER: Use the 2026 template.\nkid: Use the old one.',
    });
    assert.equal(repliesTo('kid').length, 1);
    assert.equal(repliesTo('other').length, 1, 'an old line names no card again');
  });

  it('gives a line for a card that no longer asks to no other card, closed or not', async () => {
    await childrenAsk('kid', 'other');
    let notes = 'Child other: use A.';
    await answer({
      notes,
    });
    assert.equal(repliesTo('other').length, 1);
    await tick();
    for (let line of ['Child other: also make it blue.', 'Child other: use A']) {
      notes = `${notes}\n${line}`;
      await answer({
        notes,
      });
      setCard('other', {
        columnId: 'done',
      });
    }
    assert.deepEqual(repliesTo('kid'), []);
    assert.equal(harness.service.cardWaiting('kid').reason, 'human');
    assert.match(card(ROOT).body, /also make it blue/);
  });

  // The row event as the queue delivers it, for a card whose text the event changes.
  function inputEvent(kind, revision, notes) {
    return [ROOT, {
      taskId: 'T-1',
      rowKey: '1',
      title: 'Feature',
      status: 'In progress',
      fields: {
        ...harness.row('T-1'),
        notes,
      },
    }, {
      kind,
      key: `T-1:input:${revision}:f${revision}`,
      revision,
      fingerprint: `f${revision}`,
      changed: ['notes'],
      seenAt: 1_000_000,
    }];
  }

  for (let kind of ['requirement_change', 'owner_response']) {
    for (let stop of ['after the text changed', 'before the text changed']) {
      it(`gives a repeated ${kind} that stopped ${stop} to the same cards`, async () => {
        await childrenAsk('kid', 'other');
        await harness.dispatcher.applyEvent(...inputEvent('owner_response', 5, 'Child other: use A.'));
        await tick();
        assert.equal(repliesTo('other').length, 1);

        let event = inputEvent(kind, 6, 'Child other: use A.\nChild other: also make it blue.');
        let { applyInputRevision } = harness.service;
        harness.service.applyInputRevision = async (...args) => {
          if (stop === 'after the text changed') await applyInputRevision(...args);
          throw new Error('stopped');
        };
        await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
        harness.service.applyInputRevision = applyInputRevision;
        let { note } = await harness.dispatcher.applyEvent(...event);

        assert.match(card(ROOT).body, /also make it blue/);
        assert.deepEqual(repliesTo('kid'), []);
        assert.equal(harness.service.cardWaiting('kid').reason, 'human');
        if (kind === 'owner_response') assert.match(note, /^Response acknowledged/);
        else assert.match(note, /Still waiting for the owner: kid \("Child kid"\)\./);
      });
    }
  }

  it('gives a repeated event no second card that asks meanwhile', async () => {
    await childrenAsk('kid', 'other');
    let event = inputEvent('requirement_change', 5, 'other: use A.');
    let { applyInputRevision } = harness.service;
    harness.service.applyInputRevision = async (...args) => {
      await applyInputRevision(...args);
      throw new Error('stopped');
    };
    await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
    harness.service.applyInputRevision = applyInputRevision;
    await tick();
    await harness.dispatcher.applyEvent(...event);
    assert.equal(repliesTo('other').length, 1);
    assert.deepEqual(repliesTo('kid'), []);
  });

  // The row is claimed again with new notes, and the process stops right after the card took them.
  async function claimAgainInterrupted(notes) {
    let [, row] = inputEvent('owner_response', 6, notes);
    let task = {
      ...row,
      cardId: ROOT,
      revision: 6,
      fingerprint: 'f6',
      claimedStatus: 'Ready',
      asksToRun: true,
      claim: {
        token: 'claim-2',
      },
    };
    let { applyInputRevision } = harness.service;
    harness.service.applyInputRevision = async (...args) => {
      await applyInputRevision(...args);
      throw new Error('stopped');
    };
    await assert.rejects(harness.dispatcher.start(task), /stopped/);
    harness.service.applyInputRevision = applyInputRevision;
    await harness.dispatcher.start(task);
    await harness.dispatcher.start(task);
  }

  it('gives the text of a row claimed again to the card it names after an interruption, once', async () => {
    await childrenAsk('kid', 'other');
    await claimAgainInterrupted('Child other: use A.');
    assert.equal(repliesTo('other').length, 1);
    assert.match(card('other').metadata.humanAnswer.answer, /notes: Child other: use A\./);
    assert.match(card(ROOT).metadata.humanAnswer.answer, /notes: Child other: use A\./);
    assert.deepEqual(repliesTo('kid'), []);
  });

  for (let [name, line, given] of [
    ['a card that works', 'Child other: also make it blue.', 0],
    ['the card that asks', 'Child kid: use B.', 1],
  ]) {
    it(`gives a text for ${name} in a row claimed again to no other card, while another card works`, async () => {
      await childrenAsk('kid', 'other');
      await harness.dispatcher.applyEvent(...inputEvent('owner_response', 5, 'Child other: use A.'));
      await tick();
      await claimAgainInterrupted(`Child other: use A.\n${line}`);
      assert.match(card(ROOT).body, new RegExp(line));
      assert.equal(repliesTo('kid').length, given);
    });
  }

  for (let change of ['deleted', 'moved']) {
    it(`gives the answer to the asking card when the card between it and the task was ${change} by an agent`, async () => {
      await childrenAsk('kid', 'other');
      await harness.dispatcher.applyEvent(...inputEvent('owner_response', 5, 'Child kid: go on.'));
      await harness.service.decomposeWorkItem({
        cardId: 'kid',
        childColumnId: 'ready',
        childItems: [
          {
            id: 'grandkid',
            title: 'Grandchild',
            projectId: 'shop',
            owner: 'orchestrator',
            acceptanceCriteria: ['Done'],
          },
        ],
      }, AGENT);
      await tick();
      await harness.finish('grandkid', 'ESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which one?\nWORKFLOW_RESULT: needs_human');
      assert.equal(harness.service.cardWaiting('grandkid').reason, 'human');
      await harness.poll();
      let result = change === 'deleted'
        ? harness.service.deleteWorkItem({ cardId: 'kid', force: true }, AGENT)
        : harness.service.updateWorkItem({ cardId: 'kid', patch: { parentCardId: null, metadata: { rootCardId: null } } }, AGENT);
      assert.equal(result.ok, true, JSON.stringify(result.failures));
      await harness.dispatcher.applyEvent(...inputEvent('requirement_change', 6, 'grandkid: use B.'));
      assert.equal(repliesTo('grandkid').length, 1);
      assert.deepEqual(repliesTo('other'), []);
    });
  }

  async function writeWhilePaused(...texts) {
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    for (let notes of texts) {
      await answer({
        notes,
      });
    }
    assert.deepEqual([...repliesTo('kid'), ...repliesTo('other')], []);
    harness.editRow('T-1', {
      status: 'Ready',
    });
    await harness.poll();
  }

  it('gives a text written during a pause to the asking card it names when the row resumes, once', async () => {
    await childrenAsk('kid', 'other');
    await writeWhilePaused('Child kid: Use the 2026 template.');
    assert.equal(repliesTo('kid').length, 1);
    assert.match(card('kid').metadata.humanAnswer.answer, /notes: Child kid: Use the 2026 template\./);
    assert.match(card('kid').metadata.humanAnswer.source, /@rev2$/);
    assert.deepEqual(repliesTo('other'), []);

    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    harness.editRow('T-1', {
      status: 'Ready',
    });
    await harness.poll();
    assert.equal(harness.service.getRunsForCard('kid').length > 0, true);
    assert.equal(card('kid').metadata.comments.filter(item => item.kind === 'reply').length, 1);
  });

  let stillAsks = id => {
    assert.deepEqual(repliesTo(id), []);
    assert.equal(harness.service.cardWaiting(id).reason, 'human');
  };

  it('gives nobody a text the owner took back during the pause, and releases no other card', async () => {
    await childrenAsk('kid', 'other');
    await writeWhilePaused('Child kid: delete the old data.', '');
    await tick();
    stillAsks('kid');
    stillAsks('other');
  });

  it('gives a text corrected during the pause only to the card the row names at the resume', async () => {
    await childrenAsk('kid', 'other');
    await writeWhilePaused('Child kid: use K.', 'Child other: use K.');
    assert.equal(repliesTo('other').length, 1);
    assert.match(card('other').metadata.humanAnswer.answer, /notes: Child other: use K\.\ndescription/);
    stillAsks('kid');
  });

  function assertShowsQuestion() {
    let { notification, status } = harness.row('T-1');
    assert.match(notification, /Which template/);
    assert.doesNotMatch(notification, /acknowledged/);
    assert.equal(status, 'Waiting for user');
  }

  // The card asks again, and the row shows the new question.
  async function askAgain(id) {
    await tick();
    await harness.finish(id, `ESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which template now, ${id}?\nWORKFLOW_RESULT: needs_human`);
    for (let turn = 0; turn < 3; turn++) {
      if (harness.runOf(ROOT).status === 'running') await harness.finish(ROOT, `WAIT_FOR: ${id} | the owner\nWORKFLOW_RESULT: completed`);
      await tick();
    }
    await harness.poll();
    assert.deepEqual((card(id).metadata.returns ?? []).filter(item => item.payload?.commentId && !item.consumedAt), []);
    assert.equal(harness.row('T-1').status, 'Waiting for user');
  }

  let answerOf = id => card(id).metadata.humanAnswer?.answer ?? '';
  let revisionOf = id => Number(answerOf(id).match(/revision (\d+)/)?.[1]);

  for (let status of [undefined, 'New']) {
    let extra = status ? {
      status,
    } : {};
    it(`takes a repeated text for the answer to a second question${status ? ', also with a start status' : ''}`, async () => {
      await childrenAsk('kid');
      await answer({
        notes: 'Yes.',
      });
      assert.equal(revisionOf('kid'), 2);
      await askAgain('kid');
      await answer({
        notes: 'Yes.\nYes.',
        ...extra,
      });
      assert.equal(revisionOf('kid'), 3);
      assert.match(answerOf('kid'), /notes: Yes\.\nYes\./);
    });

    it(`takes a text for an answer that the description already holds${status ? ', also with a start status' : ''}`, async () => {
      await childrenAsk('kid');
      await answer({
        notes: 'Build it.',
        ...extra,
      });
      assert.match(answerOf('kid'), /notes: Build it\./);
    });
  }

  for (let [name, before, after] of [
    ['whose spaces the owner corrects', 'Use A.  Then B.', 'Use A. Then B.'],
    ['the owner splits into lines', 'Use A. Then B.', 'Use A.\nThen B.'],
    ['a line of which the owner rewrites', 'Use A.\nThen B.', 'Use A.\nThen C.'],
  ]) {
    for (let status of ['Ready', 'New']) {
      it(`gives a text written during the pause ${name}, then ${status}`, async () => {
        await childrenAsk('kid');
        harness.editRow('T-1', {
          status: 'Paused',
        });
        await harness.poll();
        await answer({
          notes: before,
        });
        await answer({
          notes: after,
        });
        harness.editRow('T-1', {
          status,
        });
        await harness.poll();
        assert.equal(repliesTo('kid').length, 1);
        assert.ok(answerOf('kid').includes(`notes: ${after}`));
      });
    }

    it(`gives a named text written during the pause ${name} to its card of two`, async () => {
      await childrenAsk('kid', 'other');
      await writeWhilePaused(`Child kid: ${before}`, `Child kid: ${after}`);
      assert.equal(repliesTo('kid').length, 1);
      assert.ok(answerOf('kid').includes(`notes: Child kid: ${after}`));
      stillAsks('other');
    });
  }

  it('gives a text the owner moved to another input field during the pause', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    await answer({
      notes: 'Use A.',
    });
    await answer({
      notes: '',
      description: 'Build it.\nUse A.',
    });
    harness.editRow('T-1', {
      status: 'Ready',
    });
    await harness.poll();
    assert.equal(repliesTo('kid').length, 1);
    assert.match(answerOf('kid'), /description: Build it\.\nUse A\./);
    assert.doesNotMatch(answerOf('kid'), /notes:/);
  });

  it('gives a repeated event whose text changed only its spaces to the same card, once', async () => {
    await childrenAsk('kid', 'other');
    let event = inputEvent('owner_response', 5, 'Child kid: use  A.');
    let { replyToCard } = harness.service;
    harness.service.replyToCard = (args, context) => {
      if (args.cardId === 'kid') throw new Error('stopped');
      return replyToCard(args, context);
    };
    await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
    harness.service.replyToCard = replyToCard;
    event[1].fields.notes = 'Child kid: use A.';
    await harness.dispatcher.applyEvent(...event);
    assert.equal(repliesTo('kid').length, 1);
    assert.equal(repliesTo(ROOT).length, 1);
    assert.match(answerOf('kid'), /notes: Child kid: use A\./);
    stillAsks('other');
  });

  it('releases no second card by a start status at the second try, when the first card has the answer', async () => {
    await childrenAsk('kid', 'other');
    let event = inputEvent('owner_response', 5, 'Child kid: use A.');
    event[2].status = 'New';
    let { applyInputRevision } = harness.service;
    harness.service.applyInputRevision = () => {
      throw new Error('stopped');
    };
    await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
    harness.service.applyInputRevision = applyInputRevision;
    event[1].fields.notes = '';
    await harness.dispatcher.applyEvent(...event);
    assert.equal(repliesTo('kid').length, 1);
    stillAsks('other');
  });

  it('gives a card that a person answered on the board between two tries no second answer', async () => {
    await childrenAsk('kid', 'other');
    let event = inputEvent('owner_response', 5, 'Child kid: use A.');
    let { replyToCard } = harness.service;
    harness.service.replyToCard = () => {
      throw new Error('stopped');
    };
    await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
    harness.service.replyToCard = replyToCard;
    assert.equal(replyToCard({
      cardId: 'kid',
      body: 'Use B.',
    }, HUMAN).ok, true);
    await harness.dispatcher.applyEvent(...event);
    assert.equal(answerOf('kid'), 'Use B.');
    assert.equal(repliesTo('kid').length, 1);
  });

  it('says again that an edit held no answer when its event is repeated', async () => {
    await childrenAsk('kid');
    let event = inputEvent('owner_response', 5, '');
    for (let time of [1, 2]) assert.equal((await harness.dispatcher.applyEvent(...event)).stillOpen, true, `time ${time}`);
  });

  it('gives a card its older line when the owner sets only a start status', async () => {
    await childrenAsk('kid', 'other');
    await answer({
      notes: 'Child kid: use A.',
    });
    await askAgain('kid');
    harness.editRow('T-1', {
      status: 'New',
    });
    await harness.poll();
    assert.match(answerOf('kid'), /the status was set to "New"\.\nnotes: Child kid: use A\./);
    stillAsks('other');
  });

  it('tells the card of a row claimed again also when the open question was not shown yet', async () => {
    await childrenAsk('kid');
    await answer({
      notes: 'Go on.',
    });
    await tick();
    await harness.finish('kid', 'ESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which year?\nWORKFLOW_RESULT: needs_human');
    for (let turn = 0; turn < 3; turn++) {
      if (harness.runOf(ROOT).status === 'running') await harness.finish(ROOT, 'WAIT_FOR: kid | the owner\nWORKFLOW_RESULT: completed');
      await tick();
    }
    let replies = card('kid').metadata.comments.length;
    await claimAgainInterrupted('Go on.\nAnd faster.');
    assert.match(answerOf(ROOT), /And faster\./);
    assert.equal(card('kid').metadata.comments.length, replies);
  });

  it('decides again when the text names another card at the second try', async () => {
    await childrenAsk('kid', 'other');
    let event = inputEvent('owner_response', 5, 'Child kid: use A.');
    let { replyToCard } = harness.service;
    harness.service.replyToCard = () => {
      throw new Error('stopped');
    };
    await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
    harness.service.replyToCard = replyToCard;
    event[1].fields.notes = 'Child other: use A.';
    await harness.dispatcher.applyEvent(...event);
    assert.equal(repliesTo('other').length, 1);
    stillAsks('kid');
  });

  for (let [name, patch] of [
    ['removes a line', { notes: 'One.' }],
    ['reorders lines', { notes: 'Two.\nOne.' }],
    ['clears the field', { notes: '' }],
    ['joins the lines', { notes: 'One. Two.' }],
  ]) {
    it(`takes an edit that only ${name} for no answer, keeps the question on the row, and takes the next one`, async () => {
      await childrenAsk('kid');
      await answer({
        notes: 'One.\nTwo.',
      });
      await askAgain('kid');
      let replies = repliesTo(ROOT).length;
      await answer(patch);
      assert.equal(revisionOf('kid'), 2);
      assert.equal(repliesTo(ROOT).length, replies);
      assert.equal(harness.service.cardWaiting('kid').reason, 'human');
      assertShowsQuestion();
      harness.editRow('T-1', {
        status: 'New',
      });
      await harness.poll();
      assert.match(answerOf('kid'), /the status was set to "New"/);
    });
  }

  it('leaves the question of the row\'s own card open when an edit only removes a line of the description', async () => {
    await childrenAsk('kid');
    harness.moveCard(ROOT, 'needs-decision');
    await harness.poll();
    await answer({
      description: '',
    });
    assert.equal(card(ROOT).columnId, 'needs-decision');
    assert.equal(card(ROOT).metadata.humanAnswer, undefined);
    assert.equal(harness.row('T-1').status, 'Waiting for user');
    assert.doesNotMatch(harness.row('T-1').notification, /acknowledged/);
    await answer({
      notes: 'Go on.',
    });
    assert.match(answerOf(ROOT), /notes: Go on\./);
  });

  it('answers by the start status alone after the owner took the text back, without that text', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    for (let notes of ['Delete the old data.', '']) {
      await answer({
        notes,
      });
    }
    harness.editRow('T-1', {
      status: 'New',
    });
    await harness.poll();
    assert.match(answerOf('kid'), /the status was set to "New"/);
    for (let id of ['kid', ROOT]) assert.doesNotMatch(answerOf(id), /Delete the old data/);
  });

  it('shows the question again after a pause that brought no answer', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    harness.editRow('T-1', {
      status: 'Ready',
    });
    await harness.poll();
    stillAsks('kid');
    assertShowsQuestion();
  });

  it('counts the start status when the owner takes back the edit that came with it', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      notes: 'Wait',
      status: 'New',
    });
    await harness.poll();
    stillAsks('kid');
    harness.editRow('T-1', {
      notes: '',
    });
    await harness.poll();
    assert.match(answerOf('kid'), /the status was set to "New"/);
  });

  it('gives a text for a second card that asks after an ambiguous text to the card it names', async () => {
    await childrenAsk('kid', 'other');
    await answer({
      notes: 'Use A.',
    });
    stillAsks('kid');
    await tick();
    if (harness.runOf(ROOT).status === 'running') await harness.finish(ROOT, 'WAIT_FOR: kid | the owner\nWORKFLOW_RESULT: completed');
    await harness.poll();
    await answer({
      notes: 'Use A.\nChild kid: Use A.',
    });
    assert.equal(repliesTo('kid').length, 1);
    stillAsks('other');
  });

  it('gives a text taken back in the same edit as the resume to nobody', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    await answer({
      notes: 'Delete the old data.',
    });
    await answer({
      notes: '',
      status: 'Ready',
    });
    stillAsks('kid');
  });

  it('gives each card its line after a pause, and the text as the row holds it', async () => {
    await childrenAsk('kid', 'other');
    await writeWhilePaused('Child kid: use K.', 'Child kid: use K.\nChild other: use O.');
    for (let id of ['kid', 'other']) {
      assert.equal(repliesTo(id).length, 1);
      assert.match(card(id).metadata.humanAnswer.answer, /notes: Child kid: use K\.\nChild other: use O\.\ndescription/);
    }
  });

  for (let [name, notes, given] of [
    ['that the row still holds', 'Child kid: use K.', 1],
    ['that is gone from the row', 'Never mind.', 0],
  ]) {
    it(`gives a card paused on its own a text ${name} when its pause ends: ${given}`, async () => {
      await childrenAsk('kid', 'other');
      assert.equal((await harness.service.controlWorkItem({
        cardId: 'kid',
        action: 'pause',
      }, HUMAN)).ok, true);
      await answer({
        notes: 'Child kid: use K.',
      });
      await answer({
        notes,
      });
      assert.deepEqual(repliesTo('kid'), []);
      assert.notEqual((await harness.service.resumeWorkItem({
        cardId: 'kid',
      }, HUMAN)).ok, false);
      await harness.poll();
      await harness.poll();
      assert.equal(repliesTo('kid').length, given);
      stillAsks('other');
    });
  }

  it('gives a repeated event nothing the owner took off the row meanwhile', async () => {
    await childrenAsk('kid', 'other');
    let event = inputEvent('owner_response', 5, 'Child kid: delete the old data.');
    let { replyToCard } = harness.service;
    harness.service.replyToCard = () => {
      throw new Error('stopped');
    };
    await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
    harness.service.replyToCard = replyToCard;
    event[1].fields.notes = '';
    await harness.dispatcher.applyEvent(...event);
    stillAsks('kid');
    stillAsks('other');
    assert.equal(card(ROOT).metadata.humanAnswer, undefined);
  });

  it('does not follow the id of a deleted card to the task that uses it again', async () => {
    await childrenAsk('kid', 'other');
    await harness.dispatcher.applyEvent(...inputEvent('owner_response', 5, 'Child kid: go on.'));
    let split = (cardId, id) => harness.service.decomposeWorkItem({
      cardId,
      childColumnId: 'ready',
      childItems: [
        {
          id,
          title: `Card ${id}`,
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        },
      ],
    }, HUMAN);
    await split('kid', 'grandkid');
    assert.equal(harness.service.deleteWorkItem({ cardId: 'kid', force: true }, HUMAN).ok, true);
    assert.deepEqual(harness.service.openTaskCards(ROOT).map(item => item.id).sort(), ['grandkid', 'other']);
    setCard('task-2', {
      ...structuredClone(card(ROOT)),
      id: 'task-2',
      title: 'Another task',
    });
    await split('task-2', 'kid');
    assert.deepEqual(harness.service.openTaskCards('task-2').map(item => item.id), ['kid']);
    assert.deepEqual(harness.service.openTaskCards(ROOT).map(item => item.id).sort(), ['grandkid', 'other']);
  });

  it('gives an old descendant no answer of another task that uses the same card id again', async () => {
    await childrenAsk('kid');
    let old = card(ROOT);
    harness.sg.commit([
      {
        op: 'delete',
        path: `workflowCards/${ROOT}`,
      },
    ], 'test');
    setCard(ROOT, {
      ...old,
      createdAt: card('kid').createdAt + 1,
    });
    assert.deepEqual(harness.service.openTaskCards(ROOT), []);
  });

  it('gives a text written during a pause that names no asking card to none of several', async () => {
    await childrenAsk('kid', 'other');
    await writeWhilePaused('Use the 2026 template.');
    assert.deepEqual([...repliesTo('kid'), ...repliesTo('other')], []);
  });

  it('gives the answer to no card when two that ask share the name', async () => {
    await childrenAsk('kid', 'other');
    setCard('other', {
      title: 'Child kid',
    });
    await answer({
      notes: 'Child kid: Use the 2026 template.',
    });
    assert.deepEqual([...repliesTo('kid'), ...repliesTo('other')], []);
  });

  it('gives the text to the only card that asks when the row shows work in progress', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'In progress',
    });
    await harness.settle();
    let before = repliesTo('kid').length;
    // The status alone answered; the card asks again and the row still shows work in progress.
    await tick();
    await harness.finish('kid', 'ESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which year?\nWORKFLOW_RESULT: needs_human');
    await harness.poll();
    let turns = repliesTo(ROOT).length;
    let task = {
      taskId: 'T-1',
      rowKey: '1',
      title: 'Feature',
      status: 'In progress',
      fields: {
        ...harness.row('T-1'),
        notes: 'The year is 2026.',
      },
    };
    let event = {
      kind: 'requirement_change',
      key: 'T-1:requirement_change:9',
      revision: 9,
      fingerprint: 'f9',
      changed: ['notes'],
      seenAt: 1_000_000,
    };
    await harness.dispatcher.applyEvent(ROOT, task, event);
    assert.equal(repliesTo('kid').length, before + 1);
    assert.match(card('kid').metadata.humanAnswer.answer, /notes: The year is 2026\./);
    assert.match(card('kid').metadata.humanAnswer.source, /@rev9$/);
    assert.equal(repliesTo(ROOT).length, turns, 'the text is no second answer for the card of the row');
  });

  it('gives no answer to a card that only claims the task', async () => {
    await childrenAsk('kid');
    for (let [id, projectId] of [['stray', 'shop'], ['foreign', 'other-project']]) {
      setCard(id, {
        ...structuredClone(card('kid')),
        id,
        title: `Child ${id}`,
        projectId,
        parentCardId: id === 'stray' ? null : ROOT,
        createdAt: card('kid').createdAt + 1,
      });
    }
    await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual([...repliesTo('stray'), ...repliesTo('foreign')], []);
    assert.equal(repliesTo('kid').length, 1, 'they do not hold back the answer of the card that asked');
  });

  it('gives no answer to a card moved to another project', async () => {
    await childrenAsk('kid');
    setCard('kid', {
      projectId: 'other-project',
    });
    await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual(repliesTo('kid'), []);
  });

  it('takes no text for an answer to a question that was asked after it, and shows the question', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      notes: 'Go on.',
    });
    await harness.poll();
    let asked = card('kid');
    setCard('kid', {
      metadata: {
        ...asked.metadata,
        escalation: {
          ...asked.metadata.escalation,
          lastAt: 10_000_000,
        },
      },
    });
    await harness.poll(1_500);
    assert.deepEqual(repliesTo('kid'), []);
    assertShowsQuestion();
  });

  it('gives the answer to the card of the row alone when that card asks too', async () => {
    await childrenAsk('kid');
    harness.moveCard(ROOT, 'needs-decision');
    await harness.poll();
    await answer({
      notes: 'Go on.',
    });
    assert.deepEqual(repliesTo('kid'), []);
    assert.equal(repliesTo(ROOT).length, 1);
  });

  it('leaves a paused card alone and gives it the answer written meanwhile when the row resumes', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual(repliesTo('kid'), []);
    harness.editRow('T-1', {
      status: 'Ready',
    });
    await harness.poll();
    assert.equal(repliesTo('kid').length, 1);
    assert.match(card('kid').metadata.humanAnswer.answer, /notes: Use the 2026 template\./);
  });

  // The next row write that sets this status fails after (or without) reaching the row.
  function failStatusWrite(status, error, { written }) {
    let { updateRow } = harness.source;
    harness.source.updateRow = async (rowKey, patch, guard, identity) => {
      if (patch.status !== status) return updateRow(rowKey, patch, guard);
      let rows = await harness.source.listRows();
      harness.source.updateRow = updateRow;
      if (written) await updateRow(rowKey, patch, guard);
      throw error(createWriteCheck({
        rowKey,
        identity: identity ?? {
          id: 'id',
        },
        patch,
        guard,
        rows,
      }));
    };
  }

  for (let place of ['on the row', 'on the board']) {
    it(`takes no status the app wrote before a stop for an answer, after one ${place}`, async () => {
      await childrenAsk('kid', 'other');
      failStatusWrite('In progress', () => new Error('stopped'), {
        written: true,
      });
      if (place === 'on the row') {
        await assert.rejects(answer({
          notes: 'Child kid: use A.',
        }), /stopped/);
      } else {
        harness.service.replyToCard({
          cardId: 'kid',
          body: 'Use A.',
        }, HUMAN);
        await assert.rejects(harness.poll(), /stopped/);
      }
      assert.equal(harness.row('T-1').status, 'In progress');
      await harness.poll();
      await harness.poll();
      stillAsks('other');
      assert.equal(repliesTo('kid').length, 1);
    });
  }

  // The queue stops around the write that shows the second question of the card.
  async function stopAtQuestion(written) {
    await childrenAsk('kid');
    await answer({
      notes: 'Use A.',
    });
    await tick();
    failStatusWrite('Waiting for user', () => new Error('stopped'), {
      written,
    });
    await assert.rejects(askAgain('kid'), /stopped/);
    assert.equal(harness.row('T-1').status, written ? 'Waiting for user' : 'In progress');
  }

  let secondAlerts = () => harness.alerts.filter(alert => /Which template now/.test(alert.message)).length;

  it('takes a start status for the answer to a question whose write was not recorded before a stop', async () => {
    await stopAtQuestion(true);
    harness.editRow('T-1', {
      status: 'New',
    });
    let polled = await harness.poll();
    assert.deepEqual(polled.events.map(event => event.kind), ['owner_response']);
    assert.match(answerOf('kid'), /the status was set to "New"/);
    await tick();
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.equal(repliesTo('kid').length, 2);
  });

  it('shows a question whose write was not recorded before a stop with one alert', async () => {
    await stopAtQuestion(true);
    assert.equal(secondAlerts(), 0);
    for (let turn = 0; turn < 3; turn++) assert.deepEqual((await harness.poll()).events, []);
    assertShowsQuestion();
    assert.equal(secondAlerts(), 1);
  });

  it('takes no start status for the answer to a question that did not reach the row before a stop', async () => {
    await stopAtQuestion(false);
    harness.editRow('T-1', {
      status: 'New',
    });
    assert.deepEqual((await harness.poll()).events, []);
    await harness.poll();
    assert.equal(harness.service.cardWaiting('kid').reason, 'human');
    assertShowsQuestion();
    assert.equal(secondAlerts(), 1);
    harness.editRow('T-1', {
      status: 'New',
    });
    await harness.poll();
    assert.match(answerOf('kid'), /the status was set to "New"/);
  });

  it('takes no status left from an unconfirmed write for an answer, after a person edits the notification', async () => {
    await childrenAsk('kid');
    await answer({
      notes: 'Use A.',
    });
    await tick();
    assert.equal(harness.row('T-1').status, 'In progress');
    failStatusWrite('Waiting for user', check => new WriteUnconfirmedError(check), {
      written: false,
    });
    await assert.rejects(askAgain('kid'));
    assert.equal(harness.row('T-1').status, 'In progress');
    harness.editRow('T-1', {
      notification: 'My remark',
    });
    for (let turn = 0; turn < 3; turn++) await harness.poll();
    assert.equal(harness.service.cardWaiting('kid').reason, 'human');
    assert.equal(revisionOf('kid'), 2);
    assertShowsQuestion();
  });

  for (let status of ['In progress', 'Blocked', 'On hold']) {
    it(`shows the question again when the owner sets only "${status}"`, async () => {
      await childrenAsk('kid');
      harness.editRow('T-1', {
        status,
      });
      let polled = await harness.poll();
      assert.deepEqual(polled.events, []);
      stillAsks('kid');
      assert.deepEqual(repliesTo(ROOT), []);
      assertShowsQuestion();
      let { updateRow } = harness.source;
      let writes = [];
      harness.source.updateRow = (rowKey, patch, ...rest) => {
        writes.push(patch);
        return updateRow(rowKey, patch, ...rest);
      };
      await harness.poll();
      assert.deepEqual(writes, [], 'the question is written again once');
    });
  }

  it('takes no status the app writes for an answer when it is configured as a start status', async () => {
    harnessOptions = {
      queueOptions: {
        eligibleStatuses: ['Ready', 'New', 'In progress'],
      },
    };
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'In progress',
    });
    await harness.poll();
    stillAsks('kid');
    assertShowsQuestion();
  });

  it('takes a resume without a start status for no answer to a question an older build showed', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    forgetShownQuestions();
    harness.editRow('T-1', {
      status: 'In progress',
    });
    await harness.poll();
    assert.deepEqual(repliesTo(ROOT), []);
    assertShowsQuestion();
  });

  it('takes no text in a column the app writes for an answer', async () => {
    harnessOptions = {
      contextFields: ['notes', 'output', 'status'],
    };
    await childrenAsk('kid');
    harness.editRow('T-1', {
      output: 'Use A.',
    });
    for (let turn = 0; turn < 2; turn++) await harness.settle();
    stillAsks('kid');
    await answer({
      notes: 'Use B.',
    });
    assert.doesNotMatch(answerOf('kid'), /Use A|Waiting for user/);
  });

  // As after an update from a build that kept no record of the questions it showed.
  function forgetShownQuestions() {
    for (let event of harness.events(item => item.sideEffects?.some(effect => effect.type === 'owner_question'))) {
      harness.sg.commit([
        {
          op: 'delete',
          path: `workflowTransitions/${event.id}`,
        },
      ], 'test');
    }
  }

  it('gives a text for a question an older build showed to the card of the row', async () => {
    await childrenAsk('kid');
    forgetShownQuestions();
    await answer({
      notes: 'Use A.',
    });
    assert.match(answerOf(ROOT), /notes: Use A\./);
    assert.equal(repliesTo(ROOT).length, 1);
    await answer({
      notes: 'Use A.\nChild kid: yes, A.',
    });
    assert.match(answerOf('kid'), /yes, A\./);
  });

  it('gives a card no old line of which only the spaces changed beside a new line for another card', async () => {
    await childrenAsk('kid', 'other');
    await answer({
      notes: 'Child kid: use  A.',
    });
    await askAgain('kid');
    await answer({
      notes: 'Child kid: use A.\nChild other: use B.',
    });
    assert.match(answerOf('other'), /use B\./);
    assert.equal(revisionOf('kid'), 2);
    assert.equal(harness.service.cardWaiting('kid').reason, 'human');
  });

  it('gives a card no older line beside a new line for another card and a start status', async () => {
    await childrenAsk('kid', 'other');
    await answer({
      notes: 'Child kid: use A.',
    });
    await askAgain('kid');
    await answer({
      notes: 'Child kid: use A.\nChild other: use B.',
      status: 'New',
    });
    assert.match(answerOf('other'), /use B\./);
    assert.equal(revisionOf('kid'), 2);
    assert.equal(harness.service.cardWaiting('kid').reason, 'human');
  });

  it('gives a card that asks something else at the second try no answer to its first question', async () => {
    await childrenAsk('kid', 'other');
    let event = inputEvent('owner_response', 5, 'Child kid: use A.');
    let { replyToCard } = harness.service;
    harness.service.replyToCard = () => {
      throw new Error('stopped');
    };
    await assert.rejects(harness.dispatcher.applyEvent(...event), /stopped/);
    harness.service.replyToCard = replyToCard;
    let asked = card('kid');
    setCard('kid', {
      metadata: {
        ...asked.metadata,
        escalation: {
          ...asked.metadata.escalation,
          lastAt: 10_000_000,
        },
      },
    });
    await harness.dispatcher.applyEvent(...event);
    stillAsks('kid');
  });

  it('shows the question while a text written with the resume settles', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    harness.editRow('T-1', {
      status: 'In progress',
      notes: 'Use A.',
    });
    await harness.poll();
    stillAsks('kid');
    assertShowsQuestion();
    await harness.poll(1_500);
    assert.match(answerOf('kid'), /notes: Use A\./);
  });

  it('keeps a row paused although the configured pause statuses do not name it', async () => {
    harnessOptions = {
      queueOptions: {
        statusEvents: {
          pause: ['draft'],
        },
      },
    };
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['pause']);
    assert.equal(harness.row('T-1').status, 'Paused');
    await answer({
      notes: 'Use A.',
    });
    assert.deepEqual(repliesTo('kid'), []);
  });

  for (let [name, patch] of [
    ['an unnamed text', { notes: 'Use A.' }],
    ['a start status', { status: 'New' }],
  ]) {
    it(`shows the questions again, with how to answer one, after ${name} for several asking cards`, async () => {
      await childrenAsk('kid', 'other');
      let how = /Child kid: Which template for kid\?; Child other: [^\n]*\nTo answer one of these cards, add a line that starts with its title and a colon, for example "Child kid: <answer>"\./;
      assert.match(harness.row('T-1').notification, how);
      await answer(patch);
      assert.equal(repliesTo(ROOT).length, 1);
      for (let id of ['kid', 'other']) stillAsks(id);
      assertShowsQuestion();
      assert.match(harness.row('T-1').notification, how);
      assert.equal(harness.alerts.filter(alert => alert.reason === 'task_needs_decision').length, 1);
    });
  }

  describe('to a question with options', () => {
    async function childrenOffer(...ids) {
      await childrenAsk(...ids);
      for (let id of ids) setOptions(id, ['A: Old template.', 'B: New template.']);
      await harness.poll();
    }

    function setOptions(id, labels) {
      let { metadata } = card(id);
      let { escalation } = metadata;
      setCard(id, {
        metadata: {
          ...metadata,
          escalation: {
            ...escalation,
            lastEscalation: {
              ...escalation.lastEscalation,
              options: labels.map(label => ({
                id: label,
                label,
              })),
            },
          },
        },
      });
    }

    function countWrites() {
      let count = 0;
      let { updateRow } = harness.source;
      harness.source.updateRow = (...args) => {
        count += 1;
        return updateRow(...args);
      };
      return () => count;
    }

    it('lists the options an orchestrator gives in its turn', async () => {
      await childrenAsk('kid');
      await answer({
        notes: 'Ask again.',
      });
      await tick();
      await harness.finish('kid', 'ESCALATION_DETAIL: Which paper?\nESCALATION_OPTIONS: Thin | Thick\nWORKFLOW_RESULT: needs_human');
      for (let turn = 0; turn < 3; turn++) {
        if (harness.runOf(ROOT).status === 'running') await harness.finish(ROOT, 'WAIT_FOR: kid | the owner\nWORKFLOW_RESULT: completed');
        await tick();
      }
      await harness.poll();
      assert.match(harness.row('T-1').notification, /^Needs decision: Child kid: Which paper\?\nThin\nThick(\n|$)/);
    });

    it('lists the options of the card of the row itself', async () => {
      await childrenAsk('kid');
      await answer({
        notes: 'Go on.',
      });
      setCard('kid', {
        columnId: 'done',
      });
      for (let turn = 0; turn < 3 && harness.runOf(ROOT).status !== 'running'; turn++) await tick();
      await harness.finish(ROOT, [
        'Using `ESCALATION_DETAIL:` / `ESCALATION_OPTIONS:` for this decision.',
        'ESCALATION_DETAIL: Earlier draft',
        '  ESCALATION_DETAIL: Which plan?',
        'ESCALATION_OPTIONS: Short | Long',
        '```',
        'ESCALATION_DETAIL: Example only',
        'ESCALATION_OPTIONS: Example',
        '```',
        'WORKFLOW_RESULT: needs_human',
      ].join('\n'));
      await tick();
      await harness.poll();
      assert.match(harness.row('T-1').notification, /^Needs decision: Which plan\?\nShort\nLong(\n|$)/);
    });

    it('adds the options to a question that stands on the row already in one write and without a new alert', async () => {
      await childrenAsk('kid', 'other');
      let writes = countWrites();
      setOptions('kid', ['A: Old template.', 'B: New template.']);
      let alerted = harness.alerts.length;
      await harness.poll();
      assert.equal(writes(), 1);
      assert.equal(harness.row('T-1').notification, 'Needs decision: Child kid: Which template for kid?\nA: Old template.\nB: New template.\n\n'
        + 'Child other: Which template for other?\nTo answer one of these cards, add a line that starts with its title and a colon, for example "Child kid: <answer>".');
      await harness.poll();
      await harness.poll();
      assert.equal(writes(), 1);
      assert.equal(harness.alerts.length, alerted);
    });

    // A card can be created with any metadata.
    for (let [name, options, lines] of [
      ['texts', ['Oak', 'Pine'], ['Oak', 'Pine']],
      ['blank labels', [{ id: 'a', label: ' ' }, '', { id: 'b' }], []],
      ['null entries and other labels', [null, { label: 7 }, 5, { id: 'c', label: 'Pine' }], ['7', 'Pine']],
      ['no list', 'Oak', []],
      ['an object', { label: 'Oak' }, []],
    ]) {
      it(`shows the question of a card created with ${name} as its options`, { timeout: 20_000 }, async () => {
        harness = createTrackerHarness({
          rows: [
            {
              id: 'T-1',
              title: 'Feature',
              description: 'Build it.',
            },
          ],
        });
        useMainCoordinator(harness, 'shop');
        await harness.poll();
        await harness.service.createWorkItem({
          boardId: harness.board.id,
          id: 'kid',
          title: 'Child kid',
          projectId: 'shop',
          columnId: 'ready',
          parentCardId: ROOT,
          metadata: {
            escalation: {
              kind: 'needs_human',
              lastEscalation: {
                kind: 'needs_human',
                detail: 'Which one',
                options,
              },
            },
          },
        }, AGENT);
        await harness.finish(ROOT, 'WAIT_FOR: kid | the owner\nWORKFLOW_RESULT: completed');
        await harness.poll();
        assert.equal(harness.row('T-1').notification, ['Needs decision: Child kid: Which one', ...lines].join('\n'));
      });
    }

    it('names every asking card in the stage, without the options', async () => {
      harnessOptions = {
        stageField: 'stage',
      };
      await childrenOffer('kid', 'other');
      assert.equal(harness.row('T-1').stage, 'Waiting: Child kid: Which template for kid?; Child other: Which template for other?');
    });

    for (let text of ['B', 'B: New template.']) {
      it(`gives "${text}" to the only card that asks`, async () => {
        await childrenOffer('kid');
        await answer({
          notes: text,
        });
        assert.equal(repliesTo('kid').length, 1);
        assert.match(answerOf('kid'), new RegExp(`New since the question was shown:\\n- ${text}\\n\\n`));
      });

      it(`gives "${text}" to the card it is written for, and to no other`, async () => {
        await childrenOffer('kid', 'other');
        await answer({
          notes: `Child other: ${text}`,
        });
        assert.equal(repliesTo('other').length, 1);
        stillAsks('kid');
      });
    }
  });

  it('shows no hint for a single question', async () => {
    await childrenAsk('kid');
    assert.doesNotMatch(harness.row('T-1').notification, /To answer one/);
  });

  describe('beside a card that waits for a missing agent CLI', () => {
    let notice = /Claude Code CLI was not found\. Install it/;

    // The card's next start finds no CLI.
    async function missCli(id) {
      let { requestFromChild } = harness.pool.proxy;
      harness.pool.proxy.requestFromChild = async (server, method, payload) => {
        if (payload?.name !== 'delegate_task') return requestFromChild(server, method, payload);
        let text = 'Claude Code CLI is not installed or not in PATH.';
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text,
            },
          ],
          structuredContent: {
            admission: {
              notStarted: true,
              reason: 'cli_missing',
              message: text,
              provider: 'claude',
            },
          },
        };
      };
      harness.service.replyToCard({
        cardId: id,
        body: 'Use A.',
      }, HUMAN);
      await tick();
      assert.equal(harness.service.cardWaiting(id)?.cause, 'cli_missing');
    }

    it('shows the question of the other child with the notice, and gives it the text of the row', async () => {
      harnessOptions = {
        stageField: 'stage',
      };
      await childrenAsk('kid', 'other');
      await missCli('other');
      await harness.poll();
      let { notification, status } = harness.row('T-1');
      assert.equal(status, 'Waiting for user');
      assert.match(notification, /Child kid: Which template for kid\?/);
      assert.match(notification, notice);
      assert.doesNotMatch(notification, /To answer one/);
      assert.match(harness.row('T-1').stage, /^Waiting: Child kid: Which template for kid\?; .*Claude Code CLI was not found/);
      let { metadata } = card('kid');
      setCard('kid', {
        metadata: {
          ...metadata,
          escalation: {
            ...metadata.escalation,
            lastEscalation: {
              ...metadata.escalation.lastEscalation,
              options: ['Old', 'New'],
            },
          },
        },
      });
      let { stage } = harness.row('T-1');
      await harness.poll();
      assert.match(harness.row('T-1').notification, /kid\?\nOld\nNew\n\n/);
      assert.equal(harness.row('T-1').stage, stage);
      await answer({
        notes: 'Use the 2026 template.',
      });
      assert.match(answerOf('kid'), /notes: Use the 2026 template\./);
      assert.equal(answerOf('other'), 'Use A.');
      assert.doesNotMatch(harness.row('T-1').notification, /Which template for kid/);
    });

    it('shows the question of a child when the card of the row itself cannot start', async () => {
      await childrenAsk('kid', 'other');
      await missCli('other');
      harness.service.replyToCard({
        cardId: ROOT,
        body: 'Go on.',
      }, HUMAN);
      await tick();
      assert.equal(harness.service.cardWaiting(ROOT)?.cause, 'cli_missing');
      await harness.poll();
      assertShowsQuestion();
      assert.match(harness.row('T-1').notification, notice);
    });
  });
});
