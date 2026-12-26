import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { restoreConversation } from '../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { packingRefusal } from '../../src/node/workspace-lifecycle/conversation-host.js';
import { createConversationArchiver, startWorkspaceReconciler } from '../../src/node/workspace-lifecycle/runtime.js';
import { archiveFinishedConversations } from '../../src/node/workspace-lifecycle/conversations.js';
import { createWorkspaceLifecycle } from '../../src/node/workspace-lifecycle/service.js';
import { lifecycleSettingsUpdate, normalizeLifecycleSettings, PACKING } from '../../src/node/workspace-lifecycle/settings.js';

const HOUR_MS = 3_600_000;
const id = number => `2c3d4e5f-0000-4000-8000-${String(number).padStart(12, '0')}`;
const SESSION = id(1);
const LATER_TASK = id(2);
const CHAT = id(3);
const ORCHESTRATOR = 'orchestrator-key';

describe('packing the conversations nothing goes on with', () => {
  let root;
  let folders;
  let state;
  let stateGraph;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-conversations-'));
    folders = {
      projects: path.join(root, 'config', 'projects'),
      archive: path.join(root, 'archive'),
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
      settings: {},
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
    addCard('card', 30);
    stateGraph = Object.assign(new EventEmitter(), {
      get: key => (key ? key.split('/').reduce((node, part) => node?.[part], state) : state),
      getSettings: () => state.settings,
    });
  });

  afterEach(() => {
    if (root) fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function fileOf(sessionId) {
    return path.join(folders.projects, '-tmp-shop', `${sessionId}.jsonl`);
  }

  function archived() {
    return fs.existsSync(folders.archive) ? fs.readdirSync(folders.archive).sort() : [];
  }

  function save(sessionId, ageMs = 30 * HOUR_MS) {
    fs.mkdirSync(path.join(path.dirname(fileOf(sessionId)), sessionId, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(fileOf(sessionId)), sessionId, 'subagents', 'agent-1.jsonl'), '{}\n');
    fs.writeFileSync(fileOf(sessionId), '{"turn":1}\n');
    let time = new Date(Date.now() - ageMs);
    fs.utimesSync(fileOf(sessionId), time, time);
  }

  // A card that was finished some hours ago, or an open one.
  function addCard(cardId, finishedHoursAgo = null, fields = {}) {
    state.workflowCards[cardId] = {
      id: cardId,
      boardId: 'board',
      projectId: 'shop',
      columnId: finishedHoursAgo === null ? 'ready' : 'done',
      metadata: {
        enteredColumnAt: Date.now() - (finishedHoursAgo ?? 30) * HOUR_MS,
      },
      ...fields,
    };
  }

  function pack(options = {}) {
    return archiveFinishedConversations({
      stateGraph,
      folders,
      refusal: async () => null,
      ...options,
    });
  }

  async function assertKept() {
    assert.deepEqual(await pack(), {
      packed: [],
      failed: [],
      stopped: null,
    });
    assert.equal(fs.existsSync(fileOf(SESSION)), true);
  }

  it('packs one whose card is finished, with its sub-agent files', async () => {
    assert.deepEqual(await pack(), {
      packed: [SESSION],
      failed: [],
      stopped: null,
    });
    assert.deepEqual(fs.readdirSync(path.dirname(fileOf(SESSION))), []);
    assert.deepEqual(archived().map(name => name.replace(/\.\d+\./, '.')), [`${SESSION}.json`, `${SESSION}.tar.zst`]);
  });

  let reasons = {
    'the conversation was written less than six hours ago': () => save(SESSION, 5 * HOUR_MS),
    'another card that is open names it': () => {
      addCard('other', null, {
        body: `Go on from session ${SESSION}.`,
      });
    },
    'a run on it is active': () => {
      state.workflowRuns.second.status = 'recovering';
    },
    'a run on it waits': () => {
      state.workflowRuns.second.status = 'waiting';
    },
    'a task on it is active': () => {
      state.tasks[LATER_TASK].status = 'running';
    },
    'a task on it was lost': () => {
      state.tasks[LATER_TASK].status = 'lost';
    },
    'a restart has to recover it': () => {
      state.runtimeContinuity = {
        restart: {
          taskIds: {
            suspended: [SESSION],
          },
        },
      };
    },
    'a run of an open card was suspended on it': () => {
      addCard('card');
      state.workflowRuns.second.status = 'stopped';
      state.workflowRuns.second.suspension = {
        sessionId: SESSION,
      };
    },
    'a start of it waits for capacity': () => {
      state.workflowQueueEntries = {
        entry: {
          sessionId: SESSION,
        },
      };
    },
    'a task on it is queued': () => {
      state.tasks[LATER_TASK].status = 'queued';
    },
    'a task on it belongs to a direct chat': () => {
      state.chats.open = {
        archivedAt: null,
      };
      state.tasks[LATER_TASK].chatId = 'open';
    },
    'only a value beside the collections names it': () => {
      Object.assign(state, {
        lastSession: SESSION,
      });
    },
    'an event about it waits for an orchestrator': () => {
      state.orchestratorInboxes = {
        main: {
          events: [{
            id: `result:${SESSION}`,
          }],
          seen: [`result:${SESSION}`],
        },
      };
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
          enabled: true,
          cardId: 'card',
          session: SESSION,
        },
      };
    },
  };
  for (let [reason, prepare] of Object.entries(reasons)) {
    it(`leaves it alone when ${reason}`, async () => {
      prepare();
      await assertKept();
    });
  }

  let released = {
    'its card is open': () => {
      addCard('card');
    },
    'its card was finished a moment ago': () => {
      addCard('card', 0);
    },
    'its open card names the runs': () => {
      addCard('card', null, {
        entityRefs: {
          taskIds: [SESSION],
        },
      });
    },
    'it belongs to an earlier turn of a project orchestrator with open work': () => {
      state.projectOrchestrators = {
        [ORCHESTRATOR]: {
          projectId: 'shop',
          previousSessionIds: [SESSION],
          lastTurn: {
            resumedSession: SESSION,
          },
        },
      };
      state.workflowRuns.first.projectOrchestrator = ORCHESTRATOR;
      addCard('next');
    },
    'a run was prepared with it': () => {
      state.runPreparations = {
        [CHAT]: {
          sessionId: SESSION,
        },
      };
    },
    'only records mention it': () => {
      state.improvementProposalCalls = {
        call: {
          taskId: SESSION,
        },
      };
      state.orchestrationCheckpoints = {
        main: {
          pendingCallbacks: [{
            taskId: SESSION,
          }],
        },
      };
      state.workflowTransitions = {
        event: {
          sideEffects: [{
            taskId: SESSION,
          }],
        },
      };
    },
  };
  for (let [reason, prepare] of Object.entries(released)) {
    it(`packs it when ${reason}`, async () => {
      prepare();
      assert.deepEqual((await pack()).packed, [SESSION]);
    });
  }

  it('records what a later rule about the archive has to know', async () => {
    addCard('card', 30);
    state.improvementProposals = {
      idea: {
        evidence: [{
          note: `Seen in session ${SESSION}.`,
        }],
      },
      other: {
        history: [{
          taskId: SESSION,
        }],
      },
    };
    let before = Date.now();
    await pack();
    let record = JSON.parse(fs.readFileSync(path.join(folders.archive, archived()[0]), 'utf8'));
    assert.ok(record.packedAt >= before);
    assert.deepEqual(record.packedFor, {
      cards: [{
        id: 'card',
        columnId: 'done',
        finishedAt: state.workflowCards.card.metadata.enteredColumnAt,
      }],
      isDirectChat: false,
      namedBy: [{
        collection: 'improvementProposals',
        id: 'idea',
      }],
    });
    assert.equal(await restoreConversation(folders, SESSION), 'restored');
  });

  it('begins no further one after the amount of a pass', async () => {
    save(id(7));
    state.workflowRuns.first.taskIds.push(id(7));
    let limits = {
      ...PACKING,
      passBytes: 1,
    };
    assert.equal((await pack({ limits })).packed.length, 1);
    assert.equal((await pack({ limits })).packed.length, 1);
  });

  // Holds the pass at the moment when the archive has its name and the original is still in its place.
  async function packUntilAsked(during) {
    fs.appendFileSync(fileOf(SESSION), crypto.randomBytes(4_000_000).toString('base64'));
    let time = new Date(Date.now() - 30 * HOUR_MS);
    fs.utimesSync(fileOf(SESSION), time, time);
    let content = fs.readFileSync(fileOf(SESSION), 'utf8');
    let settled = false;
    let packing = pack().finally(() => {
      settled = true;
    });
    while (!settled && !archived().some(name => name.endsWith('.part'))) await new Promise(resolve => setImmediate(resolve));
    await during();
    return {
      result: await packing,
      content,
    };
  }

  it('keeps the original when a start chooses the session while it is packed', async () => {
    let { result } = await packUntilAsked(() => {
      state.tasks[id(8)] = {
        status: 'running',
        sessionId: SESSION,
      };
      stateGraph.emit('commit', {
        ops: [{
          op: 'set',
          path: `tasks/${id(8)}`,
        }],
      });
    });
    assert.deepEqual(result.packed, []);
    assert.equal(fs.existsSync(fileOf(SESSION)), true);
  });

  it('gives a run its conversation when that starts while the state still knows nothing of it', async () => {
    let restored;
    let { result, content } = await packUntilAsked(() => {
      restored = restoreConversation(folders, SESSION);
    });
    assert.ok(['present', 'restored'].includes(await restored));
    assert.deepEqual(result.failed, []);
    assert.equal(fs.readFileSync(fileOf(SESSION), 'utf8') === content, true);
  });

  it('removes empty folders of ended runs and packed sessions, and nothing else', async () => {
    let project = path.dirname(fileOf(SESSION));
    let old = new Date(Date.now() - 30 * HOUR_MS);
    let folder = (sessionId, time = old, file = null) => {
      let inner = path.join(project, sessionId, 'tool-results');
      fs.mkdirSync(inner, { recursive: true });
      if (file) fs.writeFileSync(path.join(inner, file), 'x');
      for (let dir of [inner, path.dirname(inner)]) fs.utimesSync(dir, time, time);
    };
    let runs = [10, 11, 12, 13].map(id);
    state.workflowRuns.first.taskIds.push(...runs);
    state.workflowRuns.active = {
      id: 'active',
      cardId: 'card',
      status: 'running',
      taskIds: [id(14)],
    };
    folder(id(10));
    folder(id(11), new Date());
    folder(id(12), old, 'result.txt');
    save(id(13), HOUR_MS);
    folder(id(13));
    folder(id(14));
    folder(id(15));
    await pack();
    assert.deepEqual(fs.readdirSync(project).filter(name => !name.endsWith('.jsonl')), [11, 12, 13, 14, 15].map(id));

    for (let name of fs.readdirSync(project)) fs.rmSync(path.join(project, name), {
      recursive: true,
      force: true,
    });
    let unknown = path.join(folders.projects, '-tmp-unknown');
    fs.mkdirSync(unknown);
    fs.utimesSync(unknown, old, old);
    await pack();
    assert.equal(fs.existsSync(project), true, 'it changed a moment ago');
    fs.utimesSync(project, old, old);
    await pack();
    assert.deepEqual(fs.readdirSync(folders.projects), ['-tmp-unknown']);
  });

  it('does not count an event an orchestrator has handled', async () => {
    state.orchestratorInboxes = {
      main: {
        events: [],
        seen: [`result:${SESSION}`],
      },
    };
    assert.deepEqual((await pack()).packed, [SESSION]);
  });

  it('keeps the original when its chat is opened again while it is packed', async () => {
    let { result } = await packUntilAsked(() => {
      state.chats[CHAT].archivedAt = null;
    });
    assert.deepEqual(result.packed, []);
    assert.equal(archived().some(name => name.endsWith('.tar.zst')), true);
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

  it('reports files that had to make way for a conversation a killed packer had taken out of its place', async () => {
    let aside = path.join(path.dirname(fileOf(SESSION)), `.${SESSION}.aside`);
    fs.mkdirSync(aside);
    fs.mkdirSync(folders.archive);
    fs.renameSync(fileOf(SESSION), path.join(aside, `${SESSION}.jsonl`));
    fs.writeFileSync(fileOf(SESSION), '{"late":1}\n');
    let { failed } = await pack();
    assert.equal(failed[0]?.sessionId, SESSION);
    assert.match(failed[0].error, /\.kept-/);
    assert.equal(fs.readFileSync(fileOf(SESSION), 'utf8'), '{"turn":1}\n');
  });

  it('packs nothing while the host is short of memory or disk space', async () => {
    let host = {
      isUnderPressure: async () => false,
      freeBytes: async () => 1e12,
    };
    assert.equal(await packingRefusal(folders, 1000, host), null);
    for (let change of [{ isUnderPressure: async () => true }, { freeBytes: async () => 1000 }]) {
      let refusal = (...args) => packingRefusal(...args, {
        ...host,
        ...change,
      });
      let result = await pack({ refusal });
      assert.match(result.stopped, /short of memory|too little free space/);
      assert.equal(fs.existsSync(folders.archive), false, 'no process was started');
    }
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
      state.settings = settings;
      let done;
      let ended = new Promise((resolve) => {
        done = resolve;
      });
      let archive = createConversationArchiver(stateGraph, {
        refusal: async () => null,
      });
      let stop = startWorkspaceReconciler({
        reconcile: async () => ({}),
      }, () => normalizeLifecycleSettings(settings.workspaceLifecycle), stateGraph, {
        archiveConversations: signal => archive(signal).finally(done),
      });
      await ended;
      stop();
      return fs.existsSync(fileOf(SESSION)) ? 'kept' : 'packed';
    }

    let withRoot = () => ({
      workspaceLifecycle: {
        roots: [path.join(root, 'workspaces')],
      },
    });

    it('happens where the cleanup is on', async () => {
      assert.equal(await passWith(withRoot()), 'packed');
    });

    it('does not happen without a root', async () => {
      assert.equal(await passWith({}), 'kept');
    });

    it('can be switched off, and on without a root', async () => {
      assert.equal(await passWith({
        ...withRoot(),
        conversationArchive: false,
      }), 'kept');
      assert.equal(await passWith({
        conversationArchive: true,
      }), 'packed');
    });
  });

  it('stores the switch outside the lifecycle setting, whose keys an earlier version knows', () => {
    let update = lifecycleSettingsUpdate({
      roots: ['/projects'],
      conversationArchive: false,
    });
    assert.equal(update.conversationArchive, false);
    assert.deepEqual(Object.keys(update.workspaceLifecycle).sort(), ['diskLimitBytes', 'overrides', 'reconcileMinutes', 'retentionDays', 'roots']);
    assert.equal(Object.hasOwn(lifecycleSettingsUpdate({}), 'conversationArchive'), false);
    assert.throws(() => lifecycleSettingsUpdate({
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
