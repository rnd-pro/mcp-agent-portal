import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startWorkspaceReconciler } from '../../src/node/workspace-lifecycle/runtime.js';
import { createWorkspaceLifecycle } from '../../src/node/workspace-lifecycle/service.js';
import { normalizeLifecycleSettings } from '../../src/node/workspace-lifecycle/settings.js';
import { closeBoards, openBoard } from './fixtures/card-ordering-board.js';

let conversations;
let loadError;
try {
  conversations = await import('../../src/node/workspace-lifecycle/conversations.js');
} catch (error) {
  loadError = error;
}

const HOUR_MS = 3_600_000;
const id = number => `2c3d4e5f-0000-4000-8000-${String(number).padStart(12, '0')}`;
const SESSION = id(1);
const LATER_TASK = id(2);
const CHAT = id(3);
const ORCHESTRATOR = 'orchestrator-key';

describe('packing the conversations of finished cards', () => {
  let root;
  let folders;
  let state;
  let stateGraph;
  let finished;

  beforeEach(() => {
    assert.ok(conversations, `the module is missing: ${loadError?.message}`);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-conversations-'));
    folders = {
      projects: path.join(root, 'config', 'projects'),
      archive: path.join(root, 'archive'),
    };
    finished = {
      card: Date.now() - 30 * HOUR_MS,
    };
    save(SESSION);
    state = {
      _v: 1,
      projects: {},
      chats: {
        [CHAT]: {
          workItemKey: 'card',
          sessionId: SESSION,
          archivedAt: 5,
        },
      },
      tasks: {
        [SESSION]: {
          status: 'done',
        },
        [LATER_TASK]: {
          status: 'done',
          sessionId: SESSION,
        },
      },
      workflowBoards: {},
      workflowCards: {
        card: {
          id: 'card',
          projectId: 'shop',
        },
      },
      workflowRuns: {
        first: {
          id: 'first',
          cardId: 'card',
          status: 'completed',
          taskIds: [SESSION],
        },
        second: {
          id: 'second',
          cardId: 'card',
          status: 'completed',
          taskIds: [LATER_TASK],
        },
      },
    };
    stateGraph = Object.assign(new EventEmitter(), {
      get: key => (key ? key.split('/').reduce((node, part) => node?.[part], state) : state),
    });
  });

  afterEach(async () => {
    await closeBoards();
    if (root) fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function fileOf(sessionId) {
    return path.join(folders.projects, '-tmp-shop', `${sessionId}.jsonl`);
  }

  function save(sessionId, ageMs = 30 * HOUR_MS) {
    fs.mkdirSync(path.join(path.dirname(fileOf(sessionId)), sessionId, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(fileOf(sessionId)), sessionId, 'subagents', 'agent-1.jsonl'), '{}\n');
    fs.writeFileSync(fileOf(sessionId), '{"turn":1}\n');
    let time = new Date(Date.now() - ageMs);
    fs.utimesSync(fileOf(sessionId), time, time);
  }

  function pack(finishedAt = cardId => finished[cardId] ?? null) {
    return conversations.archiveFinishedConversations({
      stateGraph,
      finishedAt,
      folders,
    });
  }

  async function assertKept() {
    assert.deepEqual(await pack(), {
      packed: [],
      failed: [],
    });
    assert.equal(fs.existsSync(fileOf(SESSION)), true);
  }

  it('packs one whose card is finished, with its sub-agent files', async () => {
    assert.deepEqual(await pack(), {
      packed: [SESSION],
      failed: [],
    });
    assert.deepEqual(fs.readdirSync(path.dirname(fileOf(SESSION))), []);
    assert.deepEqual(fs.readdirSync(folders.archive).sort(), [`${SESSION}.json`, `${SESSION}.tar.zst`]);
  });

  let reasons = {
    'the card is open': () => {
      finished.card = null;
    },
    'the card was finished less than a day ago': () => {
      finished.card = Date.now() - 23 * HOUR_MS;
    },
    'the conversation was written less than a day ago': () => save(SESSION, 23 * HOUR_MS),
    'another card that is open names it': () => {
      state.workflowCards.other = {
        id: 'other',
        body: `Go on from session ${SESSION}.`,
      };
    },
    'a run on it is active': () => {
      state.workflowRuns.second.status = 'recovering';
    },
    'a task on it is active': () => {
      state.tasks[LATER_TASK].status = 'running';
    },
    'its chat is open': () => {
      state.chats[CHAT].archivedAt = null;
    },
    'nothing names it': () => {
      Object.assign(state, {
        chats: {},
        tasks: {},
        workflowRuns: {},
      });
    },
    'a task without a card names it': () => {
      state.tasks[id(9)] = {
        status: 'done',
        sessionId: SESSION,
      };
    },
    'a record of an unknown kind names it': () => {
      state.schedules = {
        nightly: {
          session: SESSION,
        },
      };
    },
    'it belongs to a project orchestrator whose project has open work': () => {
      state.projectOrchestrators = {
        [ORCHESTRATOR]: {
          projectId: 'shop',
          previousSessionIds: [SESSION],
        },
      };
      state.workflowRuns.first.projectOrchestrator = ORCHESTRATOR;
      state.workflowCards.next = {
        id: 'next',
        projectId: 'shop',
      };
    },
    'it belongs to MAIN and any card is open': () => {
      state.workflowRuns.first.projectOrchestrator = 'main';
      state.workflowCards.elsewhere = {
        id: 'elsewhere',
        projectId: 'docs',
      };
    },
  };
  for (let [reason, prepare] of Object.entries(reasons)) {
    it(`leaves it alone when ${reason}`, async () => {
      prepare();
      await assertKept();
    });
  }

  it('packs the earlier session of a project orchestrator once the project has no open work', async () => {
    reasons['it belongs to a project orchestrator whose project has open work']();
    finished.next = finished.card;
    assert.deepEqual((await pack()).packed, [SESSION]);
  });

  it('keeps the original when its card is opened again while it is packed', async () => {
    let asked = 0;
    let result = await pack(() => (++asked > 1 ? null : finished.card));
    assert.deepEqual(result.packed, []);
    assert.ok(asked > 1);
    assert.equal(fs.existsSync(fileOf(SESSION)), true);
  });

  it('goes on with the next one when one cannot be packed', async () => {
    save(id(7));
    state.workflowRuns.first.taskIds.push(id(7));
    fs.symlinkSync('/nowhere', path.join(path.dirname(fileOf(SESSION)), SESSION, 'link'));
    let result = await pack();
    assert.deepEqual(result.packed, [id(7)]);
    assert.deepEqual(result.failed.map(item => item.sessionId), [SESSION]);
    assert.equal(fs.existsSync(fileOf(SESSION)), true);
  });

  it('takes the finish time from the board: done is, open and deleted without a record is not', () => {
    let harness = openBoard();
    harness.readyCard('b', {
      projectId: 'shop',
    });
    let finishedAt = conversations.cardFinishedAt(harness.sg, harness.service.resultsFolderOf);
    assert.equal(finishedAt('b'), null);
    harness.patchCard('b', {
      columnId: 'done',
      lifecycle: 'idle',
    }, {
      enteredColumnAt: 500,
    });
    assert.equal(finishedAt('b'), 500);
    assert.equal(finishedAt('never-there'), null);
    assert.equal(conversations.cardFinishedAt(harness.sg, () => undefined)('b'), null);
  });

  describe('in the cleanup pass', () => {
    let kept = {};

    beforeEach(() => {
      for (let name of ['CLAUDE_CONFIG_DIR', 'PORTAL_STATE_DIR']) kept[name] = process.env[name];
      process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
      process.env.PORTAL_STATE_DIR = path.join(root, 'state');
      fs.mkdirSync(path.join(root, 'workspaces'));
    });

    afterEach(() => {
      for (let [name, value] of Object.entries(kept)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    async function passWith(settings) {
      let stop = startWorkspaceReconciler({
        reconcile: async () => ({}),
      }, () => normalizeLifecycleSettings(settings), stateGraph, {
        conversationsFinishedAt: cardId => finished[cardId] ?? null,
      });
      for (let left = 40; left && fs.existsSync(fileOf(SESSION)); left--) await new Promise(resolve => setTimeout(resolve, 25));
      stop();
      return fs.existsSync(fileOf(SESSION)) ? 'kept' : 'packed';
    }

    it('happens where the cleanup is on', async () => {
      assert.equal(await passWith({
        roots: [path.join(root, 'workspaces')],
      }), 'packed');
    });

    it('does not happen without a root', async () => {
      assert.equal(await passWith({}), 'kept');
    });

    it('can be switched off, and on without a root', async () => {
      assert.equal(await passWith({
        roots: [path.join(root, 'workspaces')],
        conversationArchive: false,
      }), 'kept');
      assert.equal(await passWith({
        conversationArchive: true,
      }), 'packed');
    });
  });

  it('stores the switch only when it is set, and refuses one that is not a switch', () => {
    assert.equal(Object.hasOwn(normalizeLifecycleSettings({}), 'conversationArchive'), false);
    assert.equal(normalizeLifecycleSettings({
      conversationArchive: false,
    }).conversationArchive, false);
    assert.throws(() => normalizeLifecycleSettings({
      conversationArchive: 'yes',
    }), /must be true, false or null/);
  });

  it('adds the number and the size before and after to the usage of the inventory', async () => {
    let totals = {
      count: 2,
      bytes: 100,
      packedBytes: 10,
    };
    let lifecycle = createWorkspaceLifecycle({
      registry: {
        list: () => [],
      },
      getSettings: () => normalizeLifecycleSettings({}),
      getConversationTotals: async () => totals,
    });
    assert.deepEqual((await lifecycle.inventory()).usage.conversations, totals);
  });
});
