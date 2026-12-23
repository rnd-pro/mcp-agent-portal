// The owner answers on the tracker row; the question may come from a card below the card of the row.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { HUMAN } from './fixtures/card-ordering-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';

const ROOT = 'tracker-t-1';
const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};

describe('an owner answer for a card below the card of the row', () => {
  let harness;

  afterEach(async () => {
    await harness.close();
    harness.remove();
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
    assert.equal(humanAnswer.answer, 'Tracker owner response on row 1 (revision 2): the task was updated (notes).\nnotes: Use the 2026 template.');
    assert.match(humanAnswer.source, /^tracker:.*#row1@rev2$/);
    assert.equal(escalation, undefined, 'the question is answered');
    assert.match(card(ROOT).metadata.humanAnswer.answer, /notes: Use the 2026 template\.\n\nThe host gave this answer to the cards that asked: kid \("Child kid"\)/);

    await harness.settle();
    assert.equal(repliesTo('kid').length, 1);
    await tick();
    assert.equal(harness.service.getRunsForCard('kid').length, runs + 1, 'the child continues');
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
        if (kind === 'requirement_change') assert.match(note, /Still waiting for the owner: kid \("Child kid"\)\./);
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

  it('gives the only card that asks nothing when its text is gone at the resume, until the owner answers again', async () => {
    await childrenAsk('kid');
    harness.moveCard(ROOT, 'needs-decision');
    await harness.poll();
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    await answer({
      notes: 'Delete the old data.',
    });
    await answer({
      notes: '',
    });
    harness.editRow('T-1', {
      status: 'Ready',
    });
    await harness.settle();
    stillAsks('kid');
    assert.equal(card(ROOT).metadata.humanAnswer, undefined, 'the card of the row got no withdrawn text either');
  });

  it('gives a text corrected during the pause only to the card the row names at the resume', async () => {
    await childrenAsk('kid', 'other');
    await writeWhilePaused('Child kid: use K.', 'Child other: use K.');
    assert.equal(repliesTo('other').length, 1);
    assert.match(card('other').metadata.humanAnswer.answer, /notes: Child other: use K\.$/);
    stillAsks('kid');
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
      assert.match(card(id).metadata.humanAnswer.answer, /notes: Child kid: use K\.\nChild other: use O\.$/);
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

  it('gives the answer to the card of the row alone when the question is newer than the answer', async () => {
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
    assert.match(card(ROOT).metadata.humanAnswer.answer, /still wait for the owner: kid/);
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
});
