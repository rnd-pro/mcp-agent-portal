// Which linked Google files of a card its runs may see the metadata of and download: by who wrote the text, recorded when
// it was written. Every linked file can be read.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { recordOwnerMessage } from '../../src/node/orchestration/chat-access.js';
import { agentPrincipal, CALLER_TYPE, daemonPrincipal } from '../../src/node/server/principal.js';
import { touchesLimitState } from '../../src/node/server/state-write-guard.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { closeBoards, HUMAN, openBoard } from './fixtures/card-ordering-board.js';

const BRIEF = 'owner-brief-document-0001';
const EXTRA = 'second-document-00000001';
const FOREIGN = 'file-of-another-task-001';
const OWNER = {
  ...HUMAN,
  caller: {
    type: CALLER_TYPE.OWNER_PAGE,
    name: 'owner',
  },
};

let link = id => `https://docs.google.com/document/d/${id}/edit`;

describe('linked Google files of a card', () => {
  let harness;
  let service;

  beforeEach(() => {
    harness = openBoard();
    service = harness.service;
  });

  afterEach(closeBoards);

  function agent({ taskId = 'agent-task', cardId = null, chatId = null, main = false } = {}) {
    harness.sg.commit([{
      op: 'set',
      path: `tasks/${taskId}`,
      value: {
        workflowCardId: cardId,
        chatId,
      },
    }], 'test');
    return {
      principal: agentPrincipal({
        slug: 'project-orchestrator',
      }),
      caller: {
        type: CALLER_TYPE.AGENT_RUN,
        name: 'project-orchestrator',
        taskId,
        main,
      },
    };
  }

  function create(id, body, context, fields = {}) {
    return service.createWorkItem({
      id,
      title: `Task ${id}`,
      body,
      columnId: 'backlog',
      projectId: 'shop',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      domain: 'backend',
      ...fields,
    }, context);
  }

  function update(cardId, patch, context) {
    return service.updateWorkItem({
      cardId,
      patch,
    }, context);
  }

  // What a run of the card gets: the files it may read, and those released for metadata and download.
  async function released(cardId) {
    harness.patchCard(cardId, {
      columnId: 'in-progress',
      assignedAgent: 'backend-engineer',
    });
    await service.orchestrateWorkItem({
      cardId,
      force: true,
    });
    let { taskFiles, releasedFiles } = harness.pool.calls.at(-1).access_scope;
    return {
      taskFiles,
      releasedFiles,
    };
  }

  function dispatcher() {
    return createBoardDispatcher({
      service,
      boardId: harness.board.id,
      columnId: 'backlog',
      sourceId: 'tracker',
    });
  }

  it('count from the owner page, and not from a run or an unknown caller', async () => {
    await create('owned', `Read ${link(BRIEF)}`, OWNER);
    assert.deepEqual(await released('owned'), {
      taskFiles: [BRIEF],
      releasedFiles: [BRIEF],
    });
    await create('by-agent', `Read ${link(FOREIGN)}`, agent());
    await create('by-tool', `Read ${link(FOREIGN)}`, HUMAN);
    for (let id of ['by-agent', 'by-tool']) {
      assert.deepEqual(await released(id), {
        taskFiles: [FOREIGN],
        releasedFiles: [],
      }, id);
    }
  });

  it('are not added by an edit of a run, in any text field, nor by a later save of the owner that keeps its text', async () => {
    await create('card', `Read ${link(BRIEF)}`, OWNER);
    let run = agent({ cardId: 'card' });
    update('card', { title: `See ${link(FOREIGN)}` }, run);
    update('card', { body: `Read ${link(BRIEF)} and ${link(FOREIGN)}` }, run);
    update('card', { acceptanceCriteria: [`Uses ${link(FOREIGN)}`] }, run);
    update('card', { metadata: { callerStamps: { linkedFiles: [BRIEF, FOREIGN] } } }, run);
    update('card', { body: `Read ${link(BRIEF)}, ${link(FOREIGN)} and ${link(EXTRA)}` }, OWNER);
    assert.deepEqual(harness.card('card').metadata.callerStamps.linkedFiles, [BRIEF, EXTRA]);
    assert.deepEqual(await released('card'), {
      taskFiles: [FOREIGN, BRIEF, EXTRA],
      releasedFiles: [BRIEF, EXTRA],
    });
    assert.equal(touchesLimitState([{
      op: 'set',
      path: 'workflowCards/card/metadata/callerStamps/linkedFiles',
      value: [FOREIGN],
    }]), true);
  });

  it('end with the text: a link a run removes and writes again does not count', async () => {
    await create('card', `Read ${link(BRIEF)}`, OWNER);
    let run = agent({ cardId: 'card' });
    update('card', { body: 'Nothing.' }, run);
    update('card', { body: `Read ${link(BRIEF)}` }, run);
    assert.deepEqual(await released('card'), {
      taskFiles: [BRIEF],
      releasedFiles: [],
    });
  });

  it('count from the tracker row as the Portal reads it, also when a run wrote the same link before', async () => {
    let row = {
      taskId: 'TASK-1',
      rowKey: 'row-1',
      revision: 1,
      status: 'new',
      title: 'Summarize the brief',
      description: `Read ${link(BRIEF)}`,
      fields: {},
    };
    let { sessionId } = await dispatcher().start(row);
    assert.deepEqual(harness.card(sessionId).metadata.callerStamps.linkedFiles, [BRIEF]);
    update(sessionId, { body: `Read ${link(BRIEF)} and ${link(EXTRA)}` }, agent({ cardId: sessionId }));
    assert.deepEqual(harness.card(sessionId).metadata.callerStamps.linkedFiles, [BRIEF]);
    update(sessionId, { priority: 'high' }, {
      principal: daemonPrincipal({ channel: 'daemon' }),
      textSource: 'tracker_row',
    });
    assert.deepEqual(harness.card(sessionId).metadata.callerStamps.linkedFiles, [BRIEF], 'a row write without text');
    update(sessionId, { body: `Read ${link(EXTRA)}` }, {
      principal: daemonPrincipal({ channel: 'daemon' }),
      textSource: 'tracker_row',
    });
    assert.deepEqual(harness.card(sessionId).metadata.callerStamps.linkedFiles, [EXTRA]);
  });

  it('pass from a parent card to its children when the parent has them, and never through a foreign parent', async () => {
    await create('parent', `Read ${link(BRIEF)}`, OWNER);
    await create('foreign', `Read ${link(FOREIGN)}`, OWNER);
    let child = (id, body) => ({
      id,
      title: `Part ${id}`,
      body,
      projectId: 'shop',
      assignedAgent: 'backend-engineer',
      acceptanceCriteria: ['Done'],
      metadata: {
        callerStamps: {
          linkedFiles: [FOREIGN],
        },
      },
    });
    let own = agent({ cardId: 'parent' });
    let split = await service.decomposeWorkItem({
      cardId: 'parent',
      childItems: [child('part', `Use ${link(BRIEF)} and ${link(FOREIGN)}`)],
    }, own);
    assert.equal(split.ok, true, JSON.stringify(split));
    assert.deepEqual(harness.card('part').metadata.callerStamps.linkedFiles, [BRIEF]);
    await create('sub', `Use ${link(BRIEF)}`, own, { parentCardId: 'parent' });
    assert.deepEqual(harness.card('sub').metadata.callerStamps.linkedFiles, [BRIEF]);
    await create('stolen', `Use ${link(FOREIGN)}`, own, { parentCardId: 'foreign' });
    assert.deepEqual(harness.card('stolen').metadata.callerStamps.linkedFiles, []);
    update('sub', { body: `Use ${link(FOREIGN)}`, parentCardId: 'foreign' }, own);
    assert.deepEqual(harness.card('sub').metadata.callerStamps.linkedFiles, [], 'a new parent brings nothing');
    await create('placed', `Use ${link(FOREIGN)}`, agent({ taskId: 'main-task', main: true }), { parentCardId: 'foreign' });
    assert.deepEqual(harness.card('placed').metadata.callerStamps.linkedFiles, [FOREIGN]);
  });

  it('count from the owner\'s messages in the chat whose run creates the card, not when a run edits one', async () => {
    let chat = harness.sg.createChat({ name: 'Owner' }).id;
    recordOwnerMessage(harness.sg, chat, `Make a card for ${link(BRIEF)}`, OWNER.caller);
    recordOwnerMessage(harness.sg, chat, `Take ${link(FOREIGN)} too`, agent().caller);
    let run = agent({ chatId: chat });
    await create('asked', `Read ${link(BRIEF)} and ${link(FOREIGN)}`, run);
    assert.deepEqual(harness.card('asked').metadata.callerStamps.linkedFiles, [BRIEF]);
    recordOwnerMessage(harness.sg, chat, 'Yes, go ahead.', OWNER.caller);
    recordOwnerMessage(harness.sg, chat, `And ${link(EXTRA)}`, OWNER.caller);
    await create('later', `Read ${link(BRIEF)} and ${link(EXTRA)}`, run);
    assert.deepEqual(harness.card('later').metadata.callerStamps.linkedFiles, [BRIEF, EXTRA]);
    await create('plain', 'No link.', run);
    update('plain', { body: `Read ${link(BRIEF)}` }, run);
    assert.deepEqual(harness.card('plain').metadata.callerStamps.linkedFiles, []);
  });

  it('of an approved proposal do not count: an agent wrote its text', async () => {
    await create('approved', `Read ${link(FOREIGN)}`, {
      ...OWNER,
      textSource: 'proposal',
    }, {
      metadata: {
        proposal: {
          id: 'proposal-1',
        },
      },
    });
    assert.deepEqual(harness.card('approved').metadata.callerStamps.linkedFiles, []);
  });

  it('of a card without the record are judged by its origin', async () => {
    let created = type => ({
      createdBy: {
        type,
      },
    });
    let cards = {
      row: [{ tracker: { taskId: 'TASK-1' } }, [BRIEF]],
      owned: [{ callerStamps: created('owner_page') }, [BRIEF]],
      proposal: [{ callerStamps: created('owner_page'), proposal: { id: 'p' } }, []],
      'agent-with-tracker': [{ callerStamps: created('agent_run'), tracker: { taskId: 'TASK-2' } }, []],
      agent: [{ callerStamps: created('agent_run') }, []],
      unstamped: [{}, []],
      child: [{ callerStamps: created('agent_run') }, [BRIEF], 'row'],
      'child-of-agent': [{ callerStamps: created('agent_run') }, [], 'agent'],
    };
    for (let [id, [metadata, , parentCardId = null]] of Object.entries(cards)) {
      harness.readyCard(id, { projectId: 'shop', columnId: 'backlog' });
      let card = harness.card(id);
      harness.sg.commit([{
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          body: `Read ${link(BRIEF)}`,
          parentCardId,
          metadata,
        },
      }], 'test');
    }
    for (let [id, [, expected]] of Object.entries(cards)) {
      assert.deepEqual(await released(id), {
        taskFiles: [BRIEF],
        releasedFiles: expected,
      }, id);
    }
    // The first edit after the update records the state it finds, before the run's text comes in.
    update('row', { body: `Read ${link(BRIEF)} and ${link(FOREIGN)}` }, agent({ cardId: 'row' }));
    assert.deepEqual(harness.card('row').metadata.callerStamps.linkedFiles, [BRIEF]);
  });
});
