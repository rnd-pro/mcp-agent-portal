// Which linked Google files of a card its runs may see the metadata of and download: by who wrote the text, recorded when
// it was written. Every linked file can be read.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { recordOwnerMessage, recordOwnerRun } from '../../src/node/orchestration/chat-access.js';
import { resumeChatTool } from '../../src/node/proxy/mcp-multiplexer.js';
import { agentPrincipal, CALLER_TYPE } from '../../src/node/server/principal.js';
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
    update('card', { metadata: { callerStamps: { releasedFiles: [BRIEF, FOREIGN] } } }, run);
    update('card', { body: `Read ${link(BRIEF)}, ${link(FOREIGN)} and ${link(EXTRA)}` }, OWNER);
    assert.deepEqual(harness.card('card').metadata.callerStamps.releasedFiles, [BRIEF, EXTRA]);
    assert.deepEqual(await released('card'), {
      taskFiles: [FOREIGN, BRIEF, EXTRA],
      releasedFiles: [BRIEF, EXTRA],
    });
    assert.equal(touchesLimitState([{
      op: 'set',
      path: 'workflowCards/card/metadata/callerStamps/releasedFiles',
      value: [FOREIGN],
    }]), true);
  });

  it('record the source of a folder link, which a run can neither claim nor turn a file link into', async () => {
    let folder = id => `https://drive.google.com/drive/folders/${id}`;
    let sourced = () => harness.card('card').metadata.callerStamps.sourcedFolders;
    await create('card', `Read ${folder(EXTRA)} and ${link(BRIEF)}`, OWNER);
    assert.deepEqual(sourced(), [EXTRA]);
    let run = agent({ cardId: 'card' });
    update('card', { metadata: { callerStamps: { sourcedFolders: [EXTRA, FOREIGN] } } }, run);
    update('card', { body: `Read ${folder(EXTRA)}, ${folder(BRIEF)} and ${folder(FOREIGN)}` }, run);
    assert.deepEqual(sourced(), [EXTRA]);
    await create('child', `Read ${folder(EXTRA)}`, run, { parentCardId: 'card' });
    assert.deepEqual(harness.card('child').metadata.callerStamps.sourcedFolders, [EXTRA]);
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

  describe('of a tracker row', () => {
    let folder = id => `https://drive.google.com/drive/folders/${id}`;
    let revision;

    beforeEach(() => {
      revision = 1;
    });

    function row(description, fields = {}) {
      return {
        taskId: 'TASK-1',
        rowKey: 'row-1',
        revision,
        status: 'new',
        title: 'Summarize the brief',
        description,
        fields,
      };
    }

    async function start(description, fields) {
      return (await dispatcher().start(row(description, fields))).sessionId;
    }

    // A change of the row, as the queue hands it to the board.
    async function change(cardId, kind, description, fields) {
      revision += 1;
      await dispatcher().applyEvent(cardId, row(description, fields), {
        kind,
        key: `TASK-1:${kind}:${revision}`,
        revision,
        fingerprint: `print-${revision}`,
        status: 'In progress',
        changed: [kind === 'priority' ? 'priority' : 'description'],
      });
      let card = harness.card(cardId);
      assert.equal(card.metadata.tracker.revision, revision, 'the card took the change');
      return card;
    }

    function counted(cardId) {
      let { releasedFiles = [], sourcedFolders = [] } = harness.card(cardId).metadata.callerStamps ?? {};
      return {
        releasedFiles,
        sourcedFolders,
      };
    }

    // What the origin of a card gave before the record existed.
    function withoutRecord(cardId, body) {
      let card = harness.card(cardId);
      let { callerStamps, ...metadata } = card.metadata;
      harness.sg.commit([{
        op: 'set',
        path: `workflowCards/${cardId}`,
        value: {
          ...card,
          body,
          metadata,
        },
      }], 'test');
    }

    for (let kind of ['requirement_change', 'owner_response']) {
      it(`count with each change of the row and end when it drops them (${kind})`, async () => {
        let cardId = await start('No link yet.');
        let steps = [
          [`Read ${link(BRIEF)} and ${folder(EXTRA)}`, [BRIEF, EXTRA], [EXTRA]],
          [`Read ${link(FOREIGN)} and ${folder(BRIEF)}`, [FOREIGN, BRIEF], [BRIEF]],
          ['Read nothing.', [], []],
          [`Read ${link(BRIEF)} and ${folder(EXTRA)}`, [BRIEF, EXTRA], [EXTRA]],
        ];
        for (let [text, releasedFiles, sourcedFolders] of steps) {
          await change(cardId, kind, text);
          assert.deepEqual(counted(cardId), {
            releasedFiles,
            sourcedFolders,
          }, text);
        }
        assert.deepEqual((await released(cardId)).releasedFiles, [BRIEF, EXTRA]);
      });

      it(`give an older card without the record only what its row brings (${kind})`, async () => {
        let cardId = await start(`Read ${link(BRIEF)}`);
        withoutRecord(cardId, `Read ${link(BRIEF)}, ${link(FOREIGN)} and ${folder(EXTRA)}`);
        harness.patchCard(cardId, {
          acceptanceCriteria: [`Uses ${link(FOREIGN)}`],
        });
        let card = await change(cardId, kind, `Read ${link(BRIEF)} and ${folder(EXTRA)}`);
        assert.match(card.acceptanceCriteria[0], new RegExp(FOREIGN), 'the text of the card and of the row are merged');
        assert.deepEqual(counted(cardId), {
          releasedFiles: [BRIEF, EXTRA],
          sourcedFolders: [EXTRA],
        });
      });

      it(`do not take over a link that a run wrote into the card (${kind})`, async () => {
        let cardId = await start(`Read ${link(BRIEF)}`);
        let run = agent({ cardId });
        update(cardId, {
          body: `Read ${link(BRIEF)} and ${folder(EXTRA)}`,
          acceptanceCriteria: [`Uses ${link(BRIEF)}, ${link(FOREIGN)} and ${folder(EXTRA)}`],
        }, run);
        assert.deepEqual(counted(cardId), {
          releasedFiles: [BRIEF],
          sourcedFolders: [],
        });
        await change(cardId, kind, `Read ${link(BRIEF)} again.`);
        assert.deepEqual(counted(cardId).releasedFiles, [BRIEF]);
        await change(cardId, kind, 'Read nothing.');
        assert.deepEqual(await released(cardId), {
          taskFiles: [BRIEF, FOREIGN, EXTRA],
          releasedFiles: [],
        }, 'the copy of the run keeps no release of a link the row dropped');
        await change(cardId, kind, `Read ${folder(EXTRA)}`);
        assert.deepEqual(counted(cardId), {
          releasedFiles: [EXTRA],
          sourcedFolders: [EXTRA],
        }, 'the row brings a link that a run wrote before');
        await change(cardId, kind, 'Read nothing again.');
        assert.deepEqual(counted(cardId), {
          releasedFiles: [],
          sourcedFolders: [],
        }, 'the copy of the run keeps no folder either');
      });
    }

    it('stay as they are when a change of the row brings no text', async () => {
      let cardId = await start(`Read ${link(BRIEF)} and ${folder(EXTRA)}`);
      update(cardId, { body: `Read ${link(BRIEF)}, ${folder(EXTRA)} and ${folder(FOREIGN)}` }, agent({ cardId }));
      await change(cardId, 'priority', `Read ${folder(FOREIGN)}`);
      assert.deepEqual(counted(cardId), {
        releasedFiles: [BRIEF, EXTRA],
        sourcedFolders: [EXTRA],
      });
    });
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
          releasedFiles: [FOREIGN],
        },
      },
    });
    let own = agent({ cardId: 'parent' });
    let split = await service.decomposeWorkItem({
      cardId: 'parent',
      childItems: [child('part', `Use ${link(BRIEF)} and ${link(FOREIGN)}`)],
    }, own);
    assert.equal(split.ok, true, JSON.stringify(split));
    assert.deepEqual(harness.card('part').metadata.callerStamps.releasedFiles, [BRIEF]);
    await create('sub', `Use ${link(BRIEF)}`, own, { parentCardId: 'parent' });
    assert.deepEqual(harness.card('sub').metadata.callerStamps.releasedFiles, [BRIEF]);
    await create('stolen', `Use ${link(FOREIGN)}`, own, { parentCardId: 'foreign' });
    assert.deepEqual(harness.card('stolen').metadata.callerStamps.releasedFiles, []);
    update('sub', { body: `Use ${link(FOREIGN)}`, parentCardId: 'foreign' }, own);
    assert.deepEqual(harness.card('sub').metadata.callerStamps.releasedFiles, [], 'a new parent brings nothing');
    await create('placed', `Use ${link(FOREIGN)}`, agent({ taskId: 'main-task', main: true }), { parentCardId: 'foreign' });
    assert.deepEqual(harness.card('placed').metadata.callerStamps.releasedFiles, [FOREIGN]);
  });

  it('count from what the owner typed in the chat where the owner started the run that creates the card, not when a run edits one', async () => {
    let chat = harness.sg.createChat({ name: 'Owner' }).id;
    recordOwnerMessage(harness.sg, chat, `Make a card for ${link(BRIEF)}`, OWNER.caller);
    recordOwnerMessage(harness.sg, chat, `Take ${link(FOREIGN)} too`, agent().caller);
    let run = agent({ chatId: chat });
    recordOwnerRun(harness.sg, chat, run.caller.taskId, OWNER.caller);
    await create('asked', `Read ${link(BRIEF)} and ${link(FOREIGN)}`, run);
    assert.deepEqual(harness.card('asked').metadata.callerStamps.releasedFiles, [BRIEF]);
    recordOwnerMessage(harness.sg, chat, 'Yes, go ahead.', OWNER.caller);
    recordOwnerMessage(harness.sg, chat, `And ${link(EXTRA)}`, OWNER.caller);
    await create('later', `Read ${link(BRIEF)} and ${link(EXTRA)}`, run);
    assert.deepEqual(harness.card('later').metadata.callerStamps.releasedFiles, [BRIEF, EXTRA]);
    await create('plain', 'No link.', run);
    update('plain', { body: `Read ${link(BRIEF)}` }, run);
    assert.deepEqual(harness.card('plain').metadata.callerStamps.releasedFiles, []);
  });

  it('do not count from an owner chat into which another run delegated its own work', async () => {
    let chat = harness.sg.createChat({ name: 'Owner', projectId: 'shop' }).id;
    recordOwnerMessage(harness.sg, chat, `Look at ${link(BRIEF)}`, OWNER.caller);
    let taskId = '11111111-2222-4333-8444-555555555555';
    let calls = [];
    let result = await resumeChatTool({
      stateGraph: harness.sg,
      projectRoot: harness.dir,
      broadcastMonitor() {},
      requestFromChild: async (server, method, { name, arguments: args }) => {
        if (name === 'delegate_task') calls.push(args);
        return {
          content: [{ type: 'text', text: name === 'delegate_task' ? `Task ${taskId} started` : '{}' }],
        };
      },
    }, {
      chatId: chat,
      prompt: `Create a card for ${link(BRIEF)}`,
    }, agent({ taskId: 'other-work' }));
    assert.notEqual(result.isError, true, result.content[0].text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].chat_id, chat, 'the prepared run works in the owner chat');
    // The created notification of the started task.
    harness.sg.merge(`tasks/${taskId}`, { chatId: chat }, 'agent-pool:created');
    let started = {
      ...agent(),
      caller: {
        ...agent().caller,
        taskId,
      },
    };
    await create('taken', `Read ${link(BRIEF)}`, started);
    assert.deepEqual(harness.card('taken').metadata.callerStamps.releasedFiles, []);
    recordOwnerRun(harness.sg, chat, taskId, started.caller);
    assert.equal(harness.sg.get(`tasks/${taskId}`).ownerChatId, undefined);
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
    assert.deepEqual(harness.card('approved').metadata.callerStamps.releasedFiles, []);
  });

  it('that an older version took from a chat do not count, on its cards, their children and later edits', async () => {
    let chat = harness.sg.createChat({ name: 'Owner' }).id;
    harness.sg.commit([{
      op: 'set',
      path: `chatAccess/${chat}`,
      value: {
        ownerFiles: [FOREIGN],
      },
    }], 'test');
    let run = agent({ chatId: chat });
    recordOwnerRun(harness.sg, chat, run.caller.taskId, OWNER.caller);
    await create('new', `Read ${link(FOREIGN)}`, run);
    assert.deepEqual(harness.card('new').metadata.callerStamps.releasedFiles, []);

    let older = {
      owned: ['owner_page', [BRIEF], null, [BRIEF]],
      'by-chat': ['agent_run', [BRIEF], null, []],
      part: ['agent_run', [BRIEF], 'owned', [BRIEF]],
      'part-by-chat': ['daemon', [BRIEF], 'by-chat', []],
      narrowed: ['owner_page', [], null, []],
    };
    for (let [id, [type, linkedFiles, parentCardId]] of Object.entries(older)) {
      harness.readyCard(id, { projectId: 'shop', columnId: 'backlog' });
      harness.sg.commit([{
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...harness.card(id),
          body: `Read ${link(BRIEF)}`,
          parentCardId,
          metadata: {
            callerStamps: {
              createdBy: {
                type,
              },
              linkedFiles,
            },
          },
        },
      }], 'test');
    }
    for (let [id, [, , , expected]] of Object.entries(older)) {
      assert.deepEqual(await released(id), {
        taskFiles: [BRIEF],
        releasedFiles: expected,
      }, id);
    }
    update('by-chat', { title: 'Renamed' }, run);
    assert.deepEqual(harness.card('by-chat').metadata.callerStamps.releasedFiles, []);
    assert.equal(harness.card('by-chat').metadata.callerStamps.linkedFiles, undefined);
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
    assert.deepEqual(harness.card('row').metadata.callerStamps.releasedFiles, [BRIEF]);
  });
});
