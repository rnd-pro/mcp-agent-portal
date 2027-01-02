import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { conversationFolders, restoreConversation } from '../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { takeLock } from '../../packages/agent-pool-mcp/src/runner/conversation-files.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal } from '../../src/node/server/principal.js';
import { createQueueJournal, sourceKeyOf } from '../../src/node/tracker-queue/queue-journal.js';
import { createRowEndCheck } from '../../src/node/tracker-queue/row-end.js';
import { createClockCheck, removeOldConversations } from '../../src/node/workspace-lifecycle/conversation-expiry.js';
import { removalNotice } from '../../src/node/workspace-lifecycle/conversation-removals.js';
import { archiveFinishedConversations } from '../../src/node/workspace-lifecycle/conversations.js';
import { createConversationArchiver } from '../../src/node/workspace-lifecycle/runtime.js';
import { createWorkspaceLifecycle } from '../../src/node/workspace-lifecycle/service.js';
import { conversationArchiveHours, lifecycleSettingsUpdate, normalizeLifecycleSettings } from '../../src/node/workspace-lifecycle/settings.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const HOUR_MS = 3_600_000;
const SESSION = '4e5f6071-0000-4000-8000-000000000001';
const LATER_TASK = '4e5f6071-0000-4000-8000-000000000002';
const CHAT = 'chat-1';
const REMOVALS = new URL('../../src/node/workspace-lifecycle/conversation-removals.js', import.meta.url).href;
const RECORDS = new URL('../../packages/agent-pool-mcp/src/runner/conversation-records.js', import.meta.url).href;
const FILES = new URL('../../packages/agent-pool-mcp/src/runner/conversation-files.js', import.meta.url).href;

describe('removing packed conversations of finished work', () => {
  let root;
  let folders;
  let state;
  let stateGraph;
  let later;
  let chats;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-expiry-'));
    folders = {
      projects: path.join(root, 'config', 'projects'),
      archive: path.join(root, 'state', 'conversation-archive'),
    };
    later = 25 * HOUR_MS;
    chats = {
      [CHAT]: {
        messages: [{
          role: 'user',
          text: 'The brief of the run.',
          ts: Date.now() - 31 * HOUR_MS,
        }],
      },
    };
    state = {
      settings: {},
      chats: {
        [CHAT]: {
          workItemKey: 'card',
          agent: 'backend-engineer',
          sessionId: SESSION,
          archivedAt: 5,
        },
      },
      tasks: {
        [SESSION]: {
          status: 'done',
        },
      },
      workflowBoards: {
        board: {
          columns: [{
            id: 'ready',
          }, {
            id: 'done',
            automation: {
              action: 'close',
            },
          }],
        },
      },
      workflowCards: {},
      workflowRuns: {
        first: runFor('card', SESSION),
      },
    };
    addCard('root');
    addCard('card', {
      parentCardId: 'root',
    });
    stateGraph = Object.assign(new EventEmitter(), {
      get: key => (key ? key.split('/').reduce((node, part) => node?.[part], state) : state),
      getSettings: () => state.settings,
      readWorkingChat: id => chats[id] ?? null,
    });
    save('first');
    await pack();
  });

  afterEach(() => fs.rmSync(root, {
    recursive: true,
    force: true,
  }));

  function runFor(cardId, taskId, stage = 'execute') {
    return {
      id: `run-${cardId}`,
      cardId,
      status: 'completed',
      taskIds: [taskId],
      roleRouting: {
        stage,
        agent: 'backend-engineer',
      },
    };
  }

  function addCard(id, { finishedHoursAgo = 30, metadata = {}, ...fields } = {}) {
    state.workflowCards[id] = {
      id,
      boardId: 'board',
      columnId: 'done',
      metadata: {
        enteredColumnAt: Date.now() - finishedHoursAgo * HOUR_MS,
        ...metadata,
      },
      ...fields,
    };
  }

  // Its task record is gone, so nothing says which session it used.
  function runInChat(cardId, stage) {
    state.workflowRuns.first.sessionChatId = CHAT;
    state.workflowRuns.second = {
      ...runFor(cardId, LATER_TASK, stage),
      sessionChatId: CHAT,
    };
  }

  const original = () => path.join(folders.projects, '-tmp-shop', `${SESSION}.jsonl`);
  const archived = () => fs.readdirSync(folders.archive).sort();
  const packedNames = () => archived().filter(name => /\.\d+\.(?:tar\.zst|json)$/.test(name));

  function save(turn) {
    fs.mkdirSync(path.dirname(original()), { recursive: true });
    fs.writeFileSync(original(), `${'{"turn":0}\n'.repeat(500)}{"turn":"${turn}"}\n`);
    let time = new Date(Date.now() - 30 * HOUR_MS);
    fs.utimesSync(original(), time, time);
  }

  async function pack() {
    let { packed } = await archiveFinishedConversations({
      stateGraph,
      folders,
      refusal: async () => null,
    });
    assert.deepEqual(packed, [SESSION]);
  }

  // Another whole archive beside the first one, with other turns.
  async function packTwo() {
    save('second');
    await pack();
    assert.equal(packedNames().length, 4);
  }

  function remove(options = {}) {
    return removeOldConversations({
      stateGraph,
      folders,
      hours: 24,
      now: () => Date.now() + later,
      readRowEnd: () => 'unknown',
      refusal: async () => null,
      ...options,
    });
  }

  async function assertKept(reason, options) {
    let before = packedNames();
    let result = await remove(options);
    assert.equal(result.removed, 0);
    if (reason) assert.match(Object.keys(result.kept).join(), reason);
    assert.deepEqual(packedNames(), before);
    return result;
  }

  async function assertRemoved(options) {
    let result = await remove(options);
    assert.deepEqual([result.removed, result.kept, result.failed], [1, {}, []]);
    assert.ok(result.packedBytes > 0);
    assert.deepEqual(archived(), [`${SESSION}.removed.json`]);
  }

  function editRecord(change) {
    let file = path.join(folders.archive, archived().find(name => name.endsWith('.json')));
    let record = JSON.parse(fs.readFileSync(file, 'utf8'));
    change(record);
    fs.writeFileSync(file, JSON.stringify(record));
  }

  it('removes one when everything is proven, and leaves a note without contents', async () => {
    let before = structuredClone(state);
    await assertRemoved();
    assert.deepEqual(state, before, 'cards, runs, tasks and chats stay as they are');
    let note = JSON.parse(fs.readFileSync(path.join(folders.archive, archived()[0]), 'utf8'));
    assert.deepEqual(Object.keys(note).sort(), ['hours', 'removedAt', 'stamps']);
    assert.match(await removalNotice(SESSION, folders), /was removed on \d{4}-.* by the 24-hour rule/);
  });

  it('removes one with an earlier reply and with words of agents and the host after the end', async () => {
    let at = hours => Date.now() - hours * HOUR_MS;
    state.workflowCards.card.metadata.comments = [
      { kind: 'reply', authorRole: 'human', at: at(31) },
      { kind: 'reply', authorRole: 'agent', at: at(29) },
      { kind: 'system', authorRole: 'daemon', at: at(29) },
    ];
    chats[CHAT].messages.push({ role: 'agent', ts: at(29) });
    await assertRemoved();
  });

  describe('on a real board', () => {
    let harness;
    let at;

    // Each card with the one above it, closed 30 hours ago; the conversation is of `card`, and `leaf` had a run too.
    function closeCards(parents, { isStamped = true } = {}) {
      let { sg, service } = harness;
      for (let [id, parentCardId] of Object.entries(parents)) {
        harness.readyCard(id, {
          parentCardId,
        });
      }
      let chat = sg.createChat({
        name: 'Card',
        agent: 'backend-engineer',
        workItemKey: 'card',
        parentChatId: 'chat-main',
      }, 'test');
      sg.updateChatSession(chat.id, SESSION);
      sg.commit([
        { op: 'merge', path: `chats/${chat.id}`, value: { archivedAt: at } },
        { op: 'set', path: 'workflowRuns/first', value: { ...state.workflowRuns.first, sessionChatId: chat.id } },
        { op: 'set', path: 'workflowRuns/run-leaf', value: runFor('leaf', LATER_TASK) },
        ...Object.keys(parents).map(id => ({
          op: 'merge',
          path: `workflowCards/${id}`,
          value: {
            columnId: 'done',
            metadata: { ...service.getCard(id).metadata, enteredColumnAt: at, ...(isStamped ? { enteredColumn: 'done' } : {}) },
          },
        })),
      ], 'test');
      stateGraph = sg;
    }

    const TREE = {
      root: null,
      middle: 'root',
      card: 'middle',
      leaf: 'middle',
    };
    let write = {
      // A closed card takes no reply now; earlier versions stored one there.
      reply(cardId, context) {
        let { sg, service } = harness;
        let { columnId } = service.getCard(cardId);
        sg.merge(`workflowCards/${cardId}`, { columnId: 'ready' }, 'test');
        let result = service.replyToCard({ cardId, body: 'Please show me how this was done.' }, context);
        sg.merge(`workflowCards/${cardId}`, { columnId }, 'test');
        return result;
      },
      comment: (cardId, context) => harness.service.addCardComment({ cardId, body: 'I want to look at this again.' }, context),
    };
    let ofAgent = {
      principal: agentPrincipal({
        slug: 'backend-engineer',
      }),
    };
    let writeMuch = (cardId) => {
      for (let index = 0; index < 60; index += 1) assert.equal(write.comment(cardId, ofAgent).ok, true);
      assert.ok(harness.sg.get(`workflowCards/${cardId}`).metadata.comments.every(comment => comment.authorRole === 'agent'));
    };

    beforeEach(() => {
      at = Date.now() - 30 * HOUR_MS;
      harness = createBoardHarness({
        now: () => at,
      });
    });

    afterEach(async () => {
      await harness.close();
      harness.remove();
    });

    it('keeps it after a reply of a person on the closed root', async () => {
      // Closed without the stamp of the board: the reply then sets the time of the end.
      closeCards({ root: null, card: 'root' }, { isStamped: false });
      let before = await remove({ isDryRun: true });
      assert.deepEqual([before.removed, before.kept, before.failed], [1, {}, []]);
      at += HOUR_MS;
      assert.equal(write.reply('root').ok, true);
      await assertKept(/person wrote/);
    });

    it('keeps it while a closed card is paused, and for the whole period after the end of a paused one', async () => {
      closeCards({ root: null, card: 'root' });
      let { sg, service } = harness;
      let owner = { blockers: [OWNER_PAUSE_REASON] };
      sg.merge('workflowCards/card', owner, 'test');
      for (let pass = 0; pass < 3; pass += 1) {
        await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(), { drive: true });
        await service.reconcileWorkflowEscalations({ boardId: harness.board.id });
      }
      await assertKept(/blocked/);
      sg.merge('workflowCards/card', { columnId: 'ready' }, 'test');
      at = Date.now() + 5 * HOUR_MS;
      assert.equal((await service.retireWorkItem({ cardId: 'card' })).ok, true);
      await assertKept(/finished a short time ago/);
      later = 30 * HOUR_MS;
      await assertRemoved();
    });

    it('keeps it after words of a person between the close of its card and the close of the task', async () => {
      closeCards({ root: null, card: 'root' });
      at += HOUR_MS;
      assert.equal(write.comment('card').ok, true);
      harness.sg.merge('workflowCards/root/metadata', { enteredColumnAt: at + HOUR_MS }, 'test');
      await assertKept(/person wrote/);
    });

    for (let way of ['reply', 'comment']) {
      for (let cardId of ['root', 'middle']) {
        it(`keeps it after a ${way} of a person on the ${cardId} card and 60 comments of agents`, async () => {
          closeCards(TREE);
          at += HOUR_MS;
          assert.equal(write[way](cardId).ok, true);
          writeMuch(cardId);
          await assertKept(/person wrote/);
        });
      }
    }

    let assertStays = async (reason) => {
      later = 1000 * HOUR_MS;
      assert.equal((await assertKept(reason, {
        readRowEnd: () => 'over',
      })).keptUnknown, 1);
    };
    let putEvent = (event, id = 'odd') => harness.sg.commit([{
      op: 'set',
      path: `workflowTransitions/${id}`,
      value: event,
    }], 'test');

    for (let [who, context] of [['a person', undefined], ['an agent', ofAgent]]) {
      for (let cardId of ['root', 'leaf']) {
        it(`keeps it for good after ${who} deleted the ${cardId} card of a tracker task`, async () => {
          closeCards(TREE);
          harness.sg.merge(`workflowCards/${cardId}/metadata`, {
            tracker: {
              sourceId: 'sheet',
              taskId: 'T-1',
            },
          }, 'test');
          assert.equal(harness.service.deleteWorkItem({ cardId }, context).ok, true);
          await assertStays(/card of the work was deleted/);
        });
      }
    }

    for (let hasRun of [true, false]) {
      for (let isAsked of [true, false]) {
        it(`keeps it for good after a leaf ${hasRun ? 'with' : 'without'} a run and ${isAsked ? 'with' : 'without'} a comment of a person was deleted`, async () => {
          closeCards(TREE);
          if (!hasRun) harness.sg.commit([{ op: 'delete', path: 'workflowRuns/run-leaf' }], 'test');
          at += HOUR_MS;
          if (isAsked) assert.equal(write.comment('leaf').ok, true);
          assert.equal(harness.service.deleteWorkItem({ cardId: 'leaf' }).ok, true);
          await assertStays(/card of the work was deleted/);
        });
      }
    }

    it('keeps it for good when only the decomposition still names a deleted card', async () => {
      closeCards(TREE);
      putEvent({
        eventType: 'decomposition',
        cardId: 'root',
        createdAt: at,
        sideEffects: [{
          type: 'child_card_created',
          cardId: 'lost',
          parentCardId: 'root',
        }],
      });
      await assertStays(/card of the work was deleted/);
    });

    it('takes a comment without a role for one of a person', async () => {
      closeCards(TREE);
      at += HOUR_MS;
      putEvent({
        eventType: 'comment',
        cardId: 'root',
        createdAt: at,
        sideEffects: [{
          type: 'comment',
          kind: 'comment',
        }],
      });
      writeMuch('root');
      await assertKept(/person wrote/);
    });

    for (let createdAt of [NaN, 'yesterday', -1, 0]) {
      it(`keeps it when the time of a comment of a person is ${createdAt}`, async () => {
        closeCards(TREE);
        for (let [id, time] of [['early', at - HOUR_MS], ['odd', createdAt], ['late', at - HOUR_MS]]) putEvent({
          eventType: 'comment',
          cardId: 'root',
          createdAt: time,
          sideEffects: [{
            type: 'comment',
            kind: 'comment',
            authorRole: 'human',
          }],
        }, id);
        await assertKept(/person wrote/);
      });
    }

    let damaged = {
      'an effect is empty': {
        eventType: 'comment',
        cardId: 'leaf',
        sideEffects: [null],
      },
      'the effects are no list': {
        eventType: 'decomposition',
        sideEffects: {
          type: 'child_card_created',
          parentCardId: 'leaf',
        },
      },
      'a place is no card': {
        eventType: 'card_deleted',
        sideEffects: [{
          type: 'card_deleted',
          cardId: 'lost',
          rootCardId: null,
          above: ['leaf'],
        }],
      },
    };
    for (let [reason, event] of Object.entries(damaged)) {
      it(`keeps the tree a damaged event names when ${reason}`, async () => {
        closeCards(TREE);
        putEvent(event);
        await assertStays(/record about a card of the work is damaged/);
      });
    }

    it('counts damaged events that name no card, and keeps nothing for them', async () => {
      closeCards(TREE);
      for (let [index, event] of [null, 'x', { eventType: 'comment', sideEffects: [null] }].entries()) putEvent(event, `odd-${index}`);
      let result = await remove();
      assert.deepEqual([result.removed, result.failed, result.damagedEvents], [1, [], 3]);
    });

    it('removes a finished tree in which a person wrote during the work only', async () => {
      at -= HOUR_MS;
      harness.readyCard('leaf');
      assert.equal(write.reply('leaf').ok && write.comment('leaf').ok, true);
      at += HOUR_MS;
      closeCards(TREE);
      at += HOUR_MS;
      writeMuch('leaf');
      await assertRemoved();
    });

    it('sees a comment that a person writes between the check and the removal', async () => {
      closeCards(TREE);
      at += HOUR_MS;
      await assertKept(/person wrote/, {
        refusal: async () => {
          assert.equal(write.comment('root').ok, true);
          writeMuch('root');
          return null;
        },
      });
    });

    it('walks a long journal once while the board changes all the time', async () => {
      closeCards(TREE);
      let events = harness.sg.get('workflowTransitions');
      for (let index = 0; index < 100_000; index += 1) events[`old-${index}`] = {
        eventType: 'transition',
        cardId: 'leaf',
        createdAt: at,
        sideEffects: [],
      };
      let reads = 0;
      Object.defineProperty(events['old-0'], 'eventType', {
        enumerable: true,
        get() {
          reads += 1;
          return 'transition';
        },
      });
      let quiet = await remove({ isDryRun: true });
      assert.equal(quiet.removed, 1);
      let once = reads;
      reads = 0;
      let changes = 0;
      let timer = setInterval(() => {
        changes += 1;
        harness.sg.merge('workflowCards/leaf', {
          title: `Leaf ${changes}`,
        }, 'test');
      }, 50);
      try {
        let result = await remove({
          refusal: async () => {
            let before = changes;
            while (changes < before + 3) await new Promise(resolve => setTimeout(resolve, 10));
            return null;
          },
        });
        assert.deepEqual([result.removed, result.failed], [1, []]);
      } finally {
        clearInterval(timer);
      }
      assert.equal(reads, once);
    });
  });

  it('removes all archives of a session together', async () => {
    await packTwo();
    await assertRemoved();
  });

  let reasons = {
    'its record is damaged': [/damaged/, () => {
      fs.writeFileSync(path.join(folders.archive, archived().find(name => name.endsWith('.json'))), '{');
    }],
    'its archive has another size': [/damaged/, () => {
      fs.appendFileSync(path.join(folders.archive, archived().find(name => name.endsWith('.zst'))), 'x');
    }],
    'it is a fragment': [/fragment/, () => editRecord((record) => {
      record.isFragment = true;
    })],
    'its record names no card': [/does not name the work/, () => editRecord((record) => {
      record.packedFor.cards = [];
    })],
    'it was a direct chat': [/does not name the work/, () => editRecord((record) => {
      record.packedFor.isDirectChat = true;
    })],
    'a text named it when it was packed': [/text names it/, () => editRecord((record) => {
      record.packedFor.namedBy = [{
        collection: 'improvementProposals',
        id: 'idea',
      }];
    })],
    'a text names it now': [/text names it/, () => {
      state.improvementProposals = {
        idea: {
          note: `Seen in session ${SESSION}.`,
        },
      };
    }],
    'it was packed less than a day ago': [/packed a short time ago/, () => {
      later = 23 * HOUR_MS;
    }],
    'an orchestrator ran on it': [/orchestrator/, () => {
      state.workflowRuns.first.roleRouting.stage = 'orchestrate';
    }],
    'a turn of a project orchestrator ran on it': [/orchestrator/, () => {
      state.workflowRuns.first.projectOrchestrator = 'shop';
    }],
    'it was an earlier session of an orchestrator': [/orchestrator/, () => {
      state.projectOrchestrators = {
        shop: {
          previousSessionIds: [SESSION],
        },
      };
    }],
    'it was an earlier session of MAIN': [/orchestrator/, () => {
      state.orchestrationMain = {
        previousSessionIds: [SESSION],
      };
    }],
    'its chat is an orchestrator\'s': [/orchestrator/, () => {
      state.chats[CHAT].agent = 'orchestrator';
    }],
    'the stage of a run is not known': [/role .* not known/, () => {
      delete state.workflowRuns.first.roleRouting;
    }],
    'a task without a run went on with it': [/role .* not known/, () => {
      state.tasks[LATER_TASK] = {
        status: 'done',
        sessionId: SESSION,
        workflowCardId: 'card',
      };
    }],
    'its card is open again': [/open, held/, () => {
      state.workflowCards.card.columnId = 'ready';
    }],
    'its card is paused': [/open, held|blocked/, () => {
      state.workflowCards.card.blockers = ['Owner pause'];
    }],
    'its card is blocked': [/blocked/, () => {
      state.workflowCards.card.metadata.orchestratorBlock = {
        cause: 'duplicate_plan',
      };
    }],
    'its card was finished less than a day ago': [/finished a short time ago/, () => {
      state.workflowCards.card.metadata.enteredColumnAt = Date.now() + 2 * HOUR_MS;
    }],
    'its card was deleted': [/deleted/, () => {
      delete state.workflowCards.card;
    }],
    'the root card is open': [/open, held/, () => {
      state.workflowCards.root.columnId = 'ready';
    }],
    'the root card is missing': [/deleted/, () => {
      delete state.workflowCards.root;
    }],
    'its chat is open': [/can go on/, () => {
      state.chats[CHAT].archivedAt = null;
    }],
    'a run on it is active': [/can go on/, () => {
      state.workflowRuns.first.status = 'waiting';
    }],
    'an event about it waits': [/can go on/, () => {
      state.orchestratorInboxes = {
        shop: {
          events: [{
            taskId: SESSION,
          }],
        },
      };
    }],
    'an unknown record names it': [/can go on/, () => {
      state.schedules = {
        nightly: {
          sessionId: SESSION,
        },
      };
    }],
    'a person wrote in its chat': [/person wrote/, () => {
      state.chatAccess = {
        [CHAT]: {
          personAt: Date.now() - 29 * HOUR_MS,
        },
      };
    }],
    'its chat holds a message from after the end': [/person wrote/, () => {
      chats[CHAT].messages.push({
        role: 'user',
        text: 'One more question.',
        ts: Date.now() - 29 * HOUR_MS,
      });
    }],
    'a message in the chat of its run has no time': [/person wrote/, () => {
      state.workflowRuns.first.sessionChatId = 'chat-2';
      state.chats['chat-2'] = {
        workItemKey: 'card',
        archivedAt: 5,
      };
      chats['chat-2'] = {
        messages: [{
          role: 'user',
          text: 'One more question.',
        }],
      };
    }],
    'its chat cannot be read': [/chat of it cannot be read/, () => {
      chats = {};
    }],
    'a person replied on its closed card': [/person wrote/, () => {
      state.workflowCards.card.metadata.comments = [{
        kind: 'reply',
        authorRole: 'human',
        body: 'Thanks. One more question.',
        at: Date.now() - 29 * HOUR_MS,
      }];
    }],
    'a person replied on the closed card above': [/person wrote/, () => {
      state.workflowCards.root.metadata.comments = [{
        kind: 'reply',
        authorRole: 'human',
        body: 'Please show me how this was done.',
        at: Date.now() - 29 * HOUR_MS,
      }];
    }],
    'another card below the same root is open': [/open, held/, () => {
      addCard('beside', {
        parentCardId: 'root',
        columnId: 'ready',
      });
    }],
    'a card of the same root at another depth is open': [/open, held/, () => {
      addCard('beside', {
        parentCardId: 'root',
      });
      addCard('below', {
        parentCardId: 'beside',
        columnId: 'ready',
      });
    }],
    'a card beside it names a card above that is gone': [/deleted/, () => {
      addCard('beside', {
        parentCardId: 'lost',
        metadata: {
          rootCardId: 'root',
        },
      });
    }],
    'its cards are above each other': [/tree .* damaged/, () => {
      state.workflowCards.root.parentCardId = 'card';
    }],
    'an orchestrator also ran in its chat': [/orchestrator/, () => runInChat('card', 'orchestrate')],
    'a run of an unknown role was in its chat': [/role .* not known/, () => runInChat('card', 'consult')],
    'its chat also worked for a card that is open': [/open, held/, () => {
      addCard('other', {
        columnId: 'ready',
      });
      runInChat('other', 'audit');
    }],
    'its chat was an earlier one of an orchestrator': [/orchestrator/, () => {
      state.workflowRuns.first.sessionChatId = CHAT;
      state.projectOrchestrators = {
        shop: {
          chatId: 'chat-9',
          previousChatIds: [CHAT],
        },
      };
    }],
    'its original is there': [/project folder/, () => save('first')],
    'a folder with what made way for it is there': [/project folder/, () => {
      fs.mkdirSync(path.join(path.dirname(original()), `${SESSION}.kept-5`), { recursive: true });
    }],
    'its original is in a linked project folder': [/project folder/, () => {
      save('first');
      fs.renameSync(path.dirname(original()), path.join(root, 'elsewhere'));
      fs.symlinkSync(path.join(root, 'elsewhere'), path.dirname(original()));
    }],
    'the state cannot be read': [/could not be checked/, () => {
      Object.defineProperty(state.workflowCards.card, 'blockers', {
        enumerable: false,
        get() {
          throw new Error('unreadable');
        },
      });
    }],
  };
  for (let [reason, [expected, prepare]] of Object.entries(reasons)) {
    it(`keeps it when ${reason}`, async () => {
      await prepare();
      await assertKept(expected);
    });
  }

  it('keeps it while another process holds the session', async () => {
    let release = takeLock(folders, SESSION);
    try {
      await assertKept(/in use/);
    } finally {
      release();
    }
  });

  it('keeps one that was packed before the records said what it was for, and counts it as unknown', async () => {
    editRecord((record) => {
      delete record.packedFor;
    });
    assert.equal((await assertKept(/does not name the work/)).keptUnknown, 1);
  });

  it('keeps one that nothing names any more, and counts it as unknown', async () => {
    Object.assign(state, {
      chats: {},
      tasks: {},
      workflowRuns: {},
    });
    assert.equal((await assertKept(/nothing names it/)).keptUnknown, 1);
  });

  it('keeps it while one of two cards is not finished', async () => {
    addCard('other');
    state.tasks[LATER_TASK] = {
      status: 'done',
      sessionId: SESSION,
    };
    state.workflowRuns.second = runFor('other', LATER_TASK, 'audit');
    state.workflowCards.other.metadata.enteredColumnAt = Date.now() + 2 * HOUR_MS;
    await assertKept(/finished a short time ago/);
    state.workflowCards.other.columnId = 'ready';
    await assertKept(/open, held/);
    addCard('other');
    await assertRemoved();
  });

  it('counts a card that only the record names', async () => {
    addCard('other', {
      columnId: 'ready',
    });
    editRecord(record => record.packedFor.cards.push({
      id: 'other',
    }));
    await assertKept(/open, held/);
  });

  it('keeps it when its card is opened again between the check and the removal', async () => {
    let result = await assertKept(/open, held/, {
      refusal: async () => {
        state.workflowCards.card.columnId = 'ready';
        stateGraph.emit('commit', {
          ops: [{
            op: 'set',
            path: 'workflowCards/card',
          }],
        });
        return null;
      },
    });
    assert.deepEqual(result.failed, []);
    assert.equal(await removalNotice(SESSION, folders), null);
  });

  it('keeps it when a start chooses the session between the check and the removal', async () => {
    await assertKept(/can go on/, {
      refusal: async () => {
        state.tasks[LATER_TASK] = {
          status: 'running',
          sessionId: SESSION,
        };
        stateGraph.emit('commit', {
          ops: [{
            op: 'set',
            path: `tasks/${LATER_TASK}`,
          }],
        });
        return null;
      },
    });
  });

  it('removes nothing under memory pressure, without an age, or in a dry run', async () => {
    await assertKept(null, {
      refusal: async () => 'the host is short of memory',
    });
    await assertKept(null, {
      hours: null,
    });
    let before = archived();
    assert.equal((await remove({ isDryRun: true })).removed, 1);
    assert.deepEqual(archived(), before);
  });

  for (let suffix of ['.tar.zst', '.json']) {
    it(`removes nothing when a link is in place of the ${suffix} file`, async () => {
      let file = path.join(folders.archive, archived().find(name => name.endsWith(suffix)));
      let target = path.join(root, 'target');
      fs.renameSync(file, target);
      fs.symlinkSync(target, file);
      let { failed } = await assertKept(/could not be checked or removed/);
      assert.match(failed[0].error, /not a plain file/);
      assert.equal(fs.existsSync(target), true);
    });
  }

  it('removes nothing when a link is in place of the archive folder', async () => {
    let target = path.join(root, 'target');
    fs.renameSync(folders.archive, target);
    fs.symlinkSync(target, folders.archive);
    await assertKept(/could not be checked or removed/);
  });

  // The steps of a removal of two archives: the note, then for each archive its file and its record.
  for (let steps = 0; steps <= 5; steps += 1) {
    it(`leaves a true state when it is killed after ${steps} of its 5 steps, and goes on after a restart`, async () => {
      await packTwo();
      let killed = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        let left = ${steps};
        let die = () => process.kill(process.pid, 'SIGKILL');
        let rename = fs.renameSync;
        fs.renameSync = (...args) => {
          if (!left) die();
          rename(...args);
          left -= 1;
          if (!left) die();
        };
        let rm = fs.promises.rm;
        fs.promises.rm = async (...args) => {
          await rm(...args);
          left -= 1;
          if (!left) die();
        };
        let { removeArchives } = await import(${JSON.stringify(REMOVALS)});
        let { listArchives } = await import(${JSON.stringify(RECORDS)});
        let { takeLock } = await import(${JSON.stringify(FILES)});
        let folders = ${JSON.stringify(folders)};
        takeLock(folders, '${SESSION}');
        await removeArchives(folders, '${SESSION}', await listArchives(folders.archive, '${SESSION}'), {
          removedAt: ${Date.now()},
          hours: 24,
        });
      `], { encoding: 'utf8' });
      assert.equal(killed.signal, 'SIGKILL', killed.stderr);
      assert.equal(packedNames().length, 4 - Math.max(0, steps - 1));

      let notice = await removalNotice(SESSION, folders);
      if (steps < 4) {
        assert.equal(notice, null, 'the last archive is still there');
        let copy = {
          projects: path.join(root, 'copy', 'projects'),
          archive: path.join(root, 'copy', 'archive'),
        };
        fs.cpSync(folders.archive, copy.archive, { recursive: true });
        fs.rmSync(path.join(copy.archive, `${SESSION}.lock`), { force: true });
        assert.equal(await restoreConversation(copy, SESSION), 'restored');
        assert.match(fs.readFileSync(path.join(copy.projects, '-tmp-shop', `${SESSION}.jsonl`), 'utf8'), /"second"/);
        state.workflowCards.card.columnId = 'ready';
        assert.equal((await remove()).removed, 0);
        assert.equal(packedNames().filter(name => name.endsWith('.zst')).length, steps < 2 ? 2 : 1);
        state.workflowCards.card.columnId = 'done';
      } else {
        assert.match(notice, /was removed on/);
      }

      await remove();
      assert.deepEqual(packedNames(), []);
      assert.match(await removalNotice(SESSION, folders), /was removed on/);
    });
  }

  it('does not take a lost archive for a removed one', async () => {
    await assertRemoved();
    save('third');
    await pack();
    fs.rmSync(path.join(folders.archive, archived().find(name => name.endsWith('.zst'))));
    assert.equal(await removalNotice(SESSION, folders), null);
    await assertKept(/damaged/);
  });

  it('says nothing about a removed conversation that is back in its place', async () => {
    await assertRemoved();
    save('first');
    assert.equal(await removalNotice(SESSION, folders), null);
  });

  it('waits for an hour of an even clock after a start and after each jump', () => {
    let wall = 1_000_000;
    let run = 0;
    let isEven = createClockCheck(() => wall, () => run);
    let pass = (minutes, jump = 0) => {
      run += minutes * 60_000;
      wall += minutes * 60_000 + jump;
      return isEven();
    };
    assert.deepEqual([pass(0), pass(30), pass(30), pass(15)], [false, false, true, true]);
    assert.deepEqual([pass(15, 48 * HOUR_MS), pass(30), pass(30)], [false, false, true]);
    assert.deepEqual([pass(15, -48 * HOUR_MS), pass(60)], [false, true]);
  });

  it('removes nothing when the clock jumps during a pass or was set back', async () => {
    await assertKept(null, {
      isClockEven: () => false,
    });
    later = -48 * HOUR_MS;
    await assertKept(/packed a short time ago/);
  });

  describe('for a tracker task', () => {
    let journal;

    beforeEach(() => {
      state.workflowCards.root.metadata.tracker = {
        sourceId: 'sheet',
        taskId: 'T-1',
      };
      fs.mkdirSync(path.join(root, 'queue'));
      journal = createQueueJournal(path.join(root, 'queue', `${sourceKeyOf('sheet')}.json`));
    });

    let passWith = (entry) => {
      if (entry) journal.put({
        taskId: 'T-1',
        updatedAt: 1,
        ...entry,
      });
      return {
        readRowEnd: createRowEndCheck(path.join(root, 'queue')),
      };
    };
    let done = rowOver => ({
      state: 'done',
      shown: {
        stage: 'Done',
      },
      rowOver,
    });

    it('keeps it while the row waits for the review, or something new came in', async () => {
      for (let entry of [
        done(false),
        { state: 'running', rowOver: true },
        { ...done(true), lateInput: 'x' },
        { ...done(true), delivery: {} },
        { ...done(true), pending: {} },
      ]) assert.equal((await assertKept(/may still review/, passWith(entry))).keptUnknown, 0);
    });

    it('counts a row the queue does not know the end of as unknown', async () => {
      for (let entry of [null, done()]) {
        assert.equal((await assertKept(/end of its tracker row is not known/, passWith(entry))).keptUnknown, 1);
      }
      fs.writeFileSync(path.join(root, 'queue', `${sourceKeyOf('sheet')}.json`), '{');
      await assertKept(/end of its tracker row is not known/, passWith());
    });

    it('removes it after the owner has accepted the result', async () => {
      await assertRemoved(passWith(done(true)));
    });

    it('removes it after the owner has cancelled the task', async () => {
      await assertRemoved(passWith({
        state: 'cancelled',
        rowOver: true,
      }));
    });
  });

  it('is part of the cleanup pass, logs number and size only, and can be switched off', async (t) => {
    let kept = {};
    for (let name of ['CLAUDE_CONFIG_DIR', 'PORTAL_STATE_DIR']) kept[name] = process.env[name];
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
    process.env.PORTAL_STATE_DIR = path.join(root, 'state');
    let log = t.mock.method(console, 'error', () => {});
    let pass = async (settings, isEven = true) => {
      state.settings = settings;
      await createConversationArchiver(stateGraph, {
        refusal: async () => null,
        now: () => Date.now() + later,
        isClockEven: () => isEven,
      })(new AbortController().signal);
      return packedNames().length;
    };
    try {
      assert.equal(await pass({ conversationArchive: false }), 2);
      assert.equal(await pass({ conversationArchive: true, conversationArchiveHours: null }), 2);
      assert.equal(await pass({ conversationArchive: true }, false), 2);
      assert.equal(log.mock.callCount(), 0);
      assert.equal(await pass({ conversationArchive: true }), 0);
      assert.deepEqual(log.mock.calls.map(call => call.arguments[0].replace(/\d+\.\d/, 'N')), [
        '[workspace-lifecycle] 1 packed conversations of finished work were removed (N MB)',
      ]);
    } finally {
      for (let [name, value] of Object.entries(kept)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('shows in the dry run what would go and what stays', async () => {
    let lifecycle = createWorkspaceLifecycle({
      registry: {
        list: () => [],
      },
      getSettings: () => normalizeLifecycleSettings({}),
      getConversationRemovals: () => remove({ isDryRun: true }),
    });
    let { conversations } = await lifecycle.dryRun();
    assert.deepEqual([conversations.wouldRemove, conversations.wouldKeep, conversations.wouldKeepUnknown], [1, {}, 0]);
    delete state.workflowRuns.first.roleRouting;
    ({ conversations } = await lifecycle.dryRun());
    assert.deepEqual([conversations.wouldRemove, Object.values(conversations.wouldKeep), conversations.wouldKeepUnknown], [0, [1], 1]);
  });

  it('takes the age from its own setting, and keeps all when that is not valid', () => {
    assert.deepEqual([{}, { conversationArchiveHours: null }, { conversationArchiveHours: 48 }, { conversationArchiveHours: 0 }, { conversationArchiveHours: '24' }]
      .map(conversationArchiveHours), [24, null, 48, null, null]);
    assert.equal(lifecycleSettingsUpdate({ conversationArchiveHours: null }).conversationArchiveHours, null);
    assert.equal(Object.hasOwn(lifecycleSettingsUpdate({}), 'conversationArchiveHours'), false);
    assert.throws(() => lifecycleSettingsUpdate({ conversationArchiveHours: 0 }), /one or more, or null/);
  });
});

describe('a start in a removed conversation', () => {
  let harness;
  let note;

  beforeEach(() => {
    harness = createBoardHarness();
    note = path.join(conversationFolders().archive, `${SESSION}.removed.json`);
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, JSON.stringify({
      removedAt: Date.UTC(2030, 0, 2),
      hours: 24,
      stamps: [1],
    }));
  });

  afterEach(async () => {
    fs.rmSync(note, { force: true });
    await harness.close();
    harness.remove();
  });

  const REASON = /was removed on 2030-01-02T.* by the 24-hour rule/;

  it('is fresh and says why to a person in the chat', async () => {
    let chat = harness.sg.createChat({
      name: 'Shop',
    }, 'test');
    harness.sg.updateChatSession(chat.id, SESSION);
    let prepare = async () => (await prepareDelegateTaskCall(harness.pool.proxy, 'delegate_task', {
      chat_id: chat.id,
      cwd: harness.dir,
      prompt: 'What did you change?',
    }, {
      stateGraph: harness.sg,
    })).args;
    let args = await prepare();
    assert.deepEqual([args.session_id, args.fallback_prompt], [undefined, undefined]);
    assert.match(args.prompt, REASON);
    assert.match(args.prompt, /What did you change\?/);
    fs.rmSync(note);
    assert.equal((await prepare()).session_id, SESSION);
  });

  it('gives the run of a card its whole brief and does not block the card', async () => {
    harness.service.updateWorkflowBoard({
      mode: 'autonomous',
    }, {
      gatedBy: 'board.control',
    });
    harness.readyCard('work');
    await harness.service.orchestrateWorkItem({
      cardId: 'work',
      force: true,
    });
    await harness.finish('work', 'Plan: do the work.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    harness.sg.updateChatSession(harness.runOf('work').sessionChatId, SESSION);
    await harness.finish('work', 'Half done.\nWORKFLOW_RESULT: completed');
    for (let turn = 0; turn < 3 && harness.runOf('work').roleRouting.stage !== 'orchestrate'; turn += 1) {
      harness.clock.value += 30 * 60_000;
      await harness.service.reconcileTick.tickOnce();
    }
    await harness.finish('work', 'Plan: do the rest.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let call = harness.pool.calls.at(-1);
    assert.equal(harness.runOf('work').roleRouting.stage, 'execute');
    assert.equal(call.session_id, undefined);
    assert.match(call.prompt, REASON);
    assert.match(call.prompt, /Card work/);
    assert.equal(harness.runOf('work').status, 'running');
    assert.equal(harness.service.getCard('work').metadata.orchestratorBlock ?? null, null);
  });
});
