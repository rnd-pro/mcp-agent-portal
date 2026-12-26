import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { conversationFolders, listConversations, packConversation } from '../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { loadConfig } from '../../packages/agent-pool-mcp/src/runner/config.js';
import { getPortalStatePath } from '../../packages/agent-pool-mcp/src/runtime/paths.js';
import { createServer } from '../../packages/agent-pool-mcp/src/server.js';
import { createTask, removeTask, setNotifyCallback } from '../../packages/agent-pool-mcp/src/tools/results.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { handleConsultationTool } from '../../src/node/proxy/consultation-tools.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { cardReport } from '../../src/node/tracker-queue/board-progress.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const SESSION = '5f607182-0000-4000-8000-000000000003';
const KEPT = {
  PATH: process.env.PATH,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  AGENT_POOL_ADMISSION: process.env.AGENT_POOL_ADMISSION,
};
const REASON = /Nothing was started: the packed conversation of Claude session .* could not be unpacked/;

// Agent Pool itself takes each start in the damaged session here, with a CLI that only notes that it was started. The
// other starts go to the stub of the board fixture.
describe('a start whose packed conversation cannot be unpacked', () => {
  let harness;
  let poolCall;
  let launches;
  let archive;
  let packed;
  let transcript;
  let resumes;
  let settled;

  before(() => {
    // The temp folder of a run can be below one that Agent Pool refuses as a workspace.
    loadConfig().safety = {
      badCwdList: [],
    };
    let handler = createServer()._requestHandlers.get('tools/call');
    poolCall = payload => handler({
      method: 'tools/call',
      params: payload,
    }, {});
  });

  beforeEach(async () => {
    harness = createBoardHarness();
    launches = path.join(harness.dir, 'launches');
    let bin = path.join(harness.dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(launches)}, process.argv.includes('--resume') ? 'resumed\\n' : 'fresh\\n');
console.log(JSON.stringify({ type: 'result', result: 'Went on.\\nWORKFLOW_RESULT: completed', is_error: false, num_turns: 1, session_id: '${SESSION}' }));
`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${KEPT.PATH}`;
    process.env.CLAUDE_CONFIG_DIR = path.join(harness.dir, 'config');
    process.env.AGENT_POOL_ADMISSION = 'off';

    transcript = path.join(harness.dir, 'config', 'projects', '-tmp-shop', `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"turn":1}\n');
    let folders = conversationFolders();
    let [conversation] = await listConversations(folders.projects);
    assert.equal((await packConversation(folders, conversation)).packed, true);
    let dir = getPortalStatePath('conversation-archive');
    archive = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.tar.zst')));
    packed = fs.readFileSync(archive);
    fs.writeFileSync(archive, 'damaged');

    let ids = new Set();
    resumes = [];
    settled = [];
    let { proxy } = harness.pool;
    let stub = proxy.requestFromChild;
    proxy.stateGraph = harness.sg;
    proxy.chatWsServer.chatSubscriptions = new Map();
    proxy.broadcastMonitor = () => {};
    proxy.requestFromChild = async (server, method, payload, timeout) => {
      let args = payload?.arguments ?? {};
      if (server === 'agent-pool' && payload.name === 'delegate_task' && args.session_id === SESSION) {
        let response = await poolCall({
          name: 'delegate_task',
          arguments: {
            ...args,
            agent_slug: undefined,
          },
        });
        let taskId = response.structuredContent?.taskId;
        assert.ok(taskId, response.content[0].text);
        ids.add(taskId);
        resumes.push(taskId);
        return response;
      }
      if (server === 'agent-pool' && (payload.name === 'list_tasks' || ids.has(args.task_id))) return poolCall(payload);
      return stub(server, method, payload, timeout);
    };
    let router = new TaskRouter(proxy);
    setNotifyCallback((taskId, type, data) => {
      router.route({
        params: {
          taskId,
          type,
          data,
        },
      });
      if (['done', 'error'].includes(type)) settled.push(taskId);
    });
  });

  afterEach(async () => {
    setNotifyCallback(null);
    await harness.close();
    harness.remove();
    fs.rmSync(getPortalStatePath('conversation-archive'), {
      recursive: true,
      force: true,
    });
  });

  after(() => {
    for (let [name, value] of Object.entries(KEPT)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function settle() {
    for (let i = 0; i < 300 && settled.length < resumes.length; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(settled.length, resumes.length);
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  async function tick(count = 1) {
    for (let pass = 0; pass < count; pass += 1) {
      harness.clock.value += 30 * 60_000;
      await harness.service.reconcileTick.tickOnce();
      await settle();
    }
  }

  function runs(cardId, stage) {
    return Object.values(harness.sg.get('workflowRuns')).filter(run => run.cardId === cardId && run.roleRouting?.stage === stage);
  }

  const launched = () => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n') : []);
  const plan = way => `Plan: ${way}.\nNEXT_STAGE: execute`;

  function assertNothingLost(chatId) {
    assert.deepEqual(launched(), [], 'no CLI started, neither resumed nor fresh');
    assert.equal(harness.sg.readChatSnapshot(chatId).sessionId, SESSION);
    assert.equal(fs.readFileSync(archive, 'utf8'), 'damaged');
  }

  async function orchestrated(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({
      cardId,
      force: true,
    });
    return harness.runOf(cardId);
  }

  function autonomous() {
    harness.service.updateWorkflowBoard({
      mode: 'autonomous',
    }, {
      gatedBy: 'board.control',
    });
  }

  it('returns the card of an execute run to its orchestrator with the reason, and starts nothing by itself', async () => {
    autonomous();
    await orchestrated('work');
    await harness.finish('work', plan('do the work'));
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let first = harness.runOf('work');
    assert.equal(first.routing.stage, 'execute');
    harness.sg.updateChatSession(first.sessionChatId, SESSION);
    await harness.finish('work', 'Half done.\nWORKFLOW_RESULT: completed');
    await tick(1);
    await harness.finish('work', plan('do the rest'));
    await tick(4);

    let [failed, ...others] = runs('work', 'execute').slice(1);
    assert.deepEqual([failed.status, others.length, resumes.length], ['error', 0, 1]);
    assert.deepEqual(failed.taskIds, resumes);
    assert.match(failed.error, REASON);
    let turn = harness.runOf('work');
    assert.deepEqual([turn.roleRouting.stage, turn.status], ['orchestrate', 'running']);
    assert.match(harness.pool.calls.at(-1).prompt, REASON, 'the orchestrator reads why');
    assertNothingLost(first.sessionChatId);

    await harness.finish('work', plan('do the rest'));
    await tick(10);
    assert.equal(resumes.length, 1, 'the same plan is not started again');
    assert.equal(harness.service.getCard('work').metadata.orchestratorBlock.cause, 'duplicate_plan');
    assertNothingLost(first.sessionChatId);

    fs.writeFileSync(archive, packed);
    harness.service.replyToCard({
      cardId: 'work',
      body: 'The archive is repaired.',
    });
    await tick(1);
    await harness.finish('work', plan('go on after the repair'));
    await tick(2);
    assert.deepEqual([launched(), resumes.length], [['resumed'], 2]);
    assert.equal(runs('work', 'execute').at(-1).status, 'completed');
  });

  function assertStopped(cardId, attempts) {
    let { orchestratorBlock } = harness.service.getCard(cardId).metadata;
    assert.deepEqual([orchestratorBlock?.cause, resumes.length], ['unpack_failed', attempts]);
    let report = cardReport(harness.service, harness.service.getCard(cardId));
    assert.deepEqual([report.state, report.kind], ['waiting', 'guard'], 'the tracker row waits for the owner');
    let [, reason] = orchestratorBlock.detail.match(/twice in a row\. (Nothing was started.*?)A busy lock.*Damaged archive.*Reply here/);
    assert.match(reason, /could not be unpacked: .*\. $/, 'the reason ends with a whole sentence');
    assert.doesNotMatch(reason, /Its archive(?! is kept\. $)/);
    assert.match(report.reason, /twice in a row.*Nothing was started/);
  }

  it('stops a card after the second start in a row, although each plan is another one', async () => {
    autonomous();
    await orchestrated('work');
    await harness.finish('work', plan('do the work'));
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let { sessionChatId } = harness.runOf('work');
    harness.sg.updateChatSession(sessionChatId, SESSION);
    await harness.finish('work', 'Half done.\nWORKFLOW_RESULT: completed');
    await tick(1);
    async function answers(count) {
      for (let i = 0; i < count; i += 1) {
        let run = harness.runOf('work');
        if (run.roleRouting.stage === 'orchestrate' && run.status === 'running') await harness.finish('work', plan(`try way ${resumes.length}.${i}`));
        await tick(1);
      }
    }
    await answers(12);
    assertStopped('work', 2);
    assert.deepEqual(runs('work', 'execute').map(run => run.unpackFailed), [false, true, true]);
    let turns = runs('work', 'orchestrate').length;
    await answers(6);
    assert.deepEqual([resumes.length, runs('work', 'orchestrate').length], [2, turns], 'no further paid turn');
    assertNothingLost(sessionChatId);

    // A start that works ends the row: one later failure does not stop the card.
    fs.writeFileSync(archive, packed);
    harness.service.replyToCard({
      cardId: 'work',
      body: 'The archive is repaired.',
    });
    await tick(1);
    await harness.finish('work', plan('go on after the repair'));
    await tick(2);
    assert.equal(runs('work', 'execute').at(-1).status, 'completed');
    fs.writeFileSync(archive, 'damaged');
    fs.rmSync(transcript);
    await harness.finish('work', plan('do one thing more'));
    await tick(4);
    assert.equal(runs('work', 'execute').at(-1).unpackFailed, true);
    assert.equal(harness.service.getCard('work').metadata.orchestratorBlock ?? null, null);
    assert.equal(harness.runOf('work').roleRouting.stage, 'orchestrate');
  });

  it('stops a card after two turns when the conversation of its orchestrator is the damaged one', async () => {
    autonomous();
    let { sessionChatId } = await orchestrated('one');
    harness.sg.updateChatSession(sessionChatId, SESSION);
    await harness.finish('one', plan('do the work'));
    await orchestrated('two');
    await settle();
    await tick(40);
    assertStopped('two', 2);
    assertNothingLost(sessionChatId);

    fs.writeFileSync(archive, packed);
    harness.service.replyToCard({
      cardId: 'two',
      body: 'The archive is repaired.',
    });
    await tick(1);
    assert.deepEqual(launched(), ['resumed']);
  });

  it('stops a card although one of its stored runs has no list of tasks', async () => {
    autonomous();
    let { sessionChatId } = await orchestrated('one');
    harness.sg.updateChatSession(sessionChatId, SESSION);
    await harness.finish('one', plan('do the work'));
    let first = await orchestrated('two');
    let damaged = { ...harness.sg.get(`workflowRuns/${first.id}`) };
    delete damaged.taskIds;
    harness.sg.set('workflowRuns/run-damaged', {
      ...damaged,
      id: 'run-damaged',
      status: 'error',
    }, 'test');
    await settle();
    await tick(40);
    assertStopped('two', 2);
  });

  it('answers a person in the chat with the reason, and goes on with the conversation after the repair', async () => {
    let chat = harness.sg.createChat({
      name: 'Shop',
    }, 'test');
    harness.sg.updateChatSession(chat.id, SESSION);
    let write = async prompt => {
      let { args } = await prepareDelegateTaskCall(harness.pool.proxy, 'delegate_task', {
        chat_id: chat.id,
        cwd: harness.dir,
        prompt,
      }, {
        stateGraph: harness.sg,
      });
      await harness.pool.proxy.requestFromChild('agent-pool', 'tools/call', {
        name: 'delegate_task',
        arguments: args,
      });
      await settle();
      return harness.sg.readChatSnapshot(chat.id).messages.filter(message => message.role === 'agent').at(-1).text;
    };
    assert.match(await write('What did you change?'), REASON);
    assertNothingLost(chat.id);

    fs.writeFileSync(archive, packed);
    assert.match(await write('And now?'), /Went on/);
    assert.deepEqual(launched(), ['resumed']);
  });

  it('fails a consultation in the session and adds no message to the chat of the consultant', async () => {
    let parent = harness.sg.createChat({
      agent: 'orchestrator',
    });
    harness.sg.set('workflowRuns/asking', {
      id: 'asking',
      cardId: 'shop',
      taskIds: ['asking'],
      sessionChatId: parent.id,
    });
    createTask('asking', 'ask', null, 'yolo', harness.dir);
    let manager = {
      stateGraph: harness.sg,
      requestFromChild: (server, method, payload) => poolCall(payload),
    };
    let consult = () => handleConsultationTool(manager, 'request_consultation', {
      context: 'Shop',
      proposal: 'Pack the orders',
      cwd: harness.dir,
    }, {
      source: 'mcp-http',
      context: {
        verifiedTaskId: 'asking',
      },
    });
    assert.equal((await consult()).structuredContent.status, 'done');
    let { id } = harness.sg.listChats().find(chat => chat.agent === 'consultant');
    let texts = () => harness.sg.getChat(id).messages.filter(message => ['user', 'agent'].includes(message.role)).map(message => message.text);
    assert.equal(harness.sg.getChat(id).sessionId, SESSION);
    let before = texts();
    let answer = await consult();
    removeTask('asking');
    assert.deepEqual([answer.isError, answer.structuredContent.status], [true, 'error']);
    assert.match(answer.structuredContent.error, REASON);
    assert.deepEqual(texts(), before);
    assert.deepEqual(launched(), ['fresh']);
  });
});
