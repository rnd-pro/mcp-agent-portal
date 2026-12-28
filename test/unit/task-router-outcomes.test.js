import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { formatTaskResult } from '../../packages/agent-pool-mcp/src/tools/task-result-format.js';
import { taskStore } from '../../packages/agent-pool-mcp/src/tools/task-store.js';
import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { StateGraph } from '../../src/node/state-graph.js';

const NO_ANSWER = 'The run ended without an answer.';

/**
 * Ends a task of a chat through the Agent Pool's own result text, and returns what the chat and the record keep.
 * @param {import('node:test').TestContext} t
 * @param {object} entry the ended task as Agent Pool stores it
 * @param {string} [streamed] what the run said before its end
 */
async function settle(t, entry, streamed) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-router-outcomes-'));
  let sg = new StateGraph({
    snapshotPath: path.join(dir, 'state.json'),
    walPath: path.join(dir, 'state.wal'),
    chatsDir: path.join(dir, 'chats'),
  });
  let taskId = `task-${path.basename(dir)}`;
  taskStore.set(taskId, { prompt: 'p', startedAt: 1, liveEvents: [], ...entry });
  t.after(async () => {
    taskStore.delete(taskId);
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let proxy = {
    stateGraph: sg,
    broadcastMonitor() {},
    requestFromChild: async (_server, _method, { name }) => (name === 'get_task_result' ? formatTaskResult(taskId)
      : { content: [{ type: 'text', text: '[]' }] }),
  };
  let router = proxy.taskRouter = new TaskRouter(proxy);
  let chatId = sg.createChat({}).id;
  if (streamed) sg.appendChatMessage(chatId, { role: 'agent', text: streamed, taskId, streaming: true });
  sg.updateChatTask(chatId, taskId);
  router.route({ params: { taskId, type: entry.status, data: { meta: { chatId, status: entry.status }, result: entry.result } } });
  while (sg.getChat(chatId).pendingTaskId) await new Promise(resolve => setImmediate(resolve));
  let read = () => ({
    answer: sg.getChat(chatId).messages.filter(message => message.role === 'agent').at(-1)?.text,
    chat: sg.getChat(chatId).lastTaskStatus,
    task: sg.get(`tasks/${taskId}`).status,
  });
  return {
    ...read(),
    async afterReading() {
      await handlePortalOrchestratorTool(proxy, 'get_chat_task_result', { chatId, taskId }, 'mcp', { stateGraph: sg });
      return read();
    },
  };
}

let interrupted = (response, extra) => ({
  status: 'error',
  error: 'The run was stopped at its 2400s ceiling after 2400s.',
  result: {
    response,
    errors: [],
    exitCode: null,
    signal: 'SIGTERM',
    stopped: { reason: 'ceiling', limitSeconds: 2400, elapsedSeconds: 2400 },
    ...extra,
  },
});

describe('the end of a run in its chat', () => {
  it('is an error without an exit code, and keeps the partial answer beside the failure', async (t) => {
    let ended = await settle(t, interrupted('Half of the work is done.'), 'Half of');
    assert.equal(ended.chat, 'error');
    assert.match(ended.answer, /^Half of the work is done\.\n\n[^]*Task failed: The run was stopped at its 2400s ceiling/);
  });

  it('keeps what the run said when its result has no final answer', async (t) => {
    let ended = await settle(t, interrupted('', {
      errors: ['Codex was interrupted (timeout: ceiling). Inspect the run before resuming.'],
      outcome: { process: { code: null, signal: 'SIGTERM', timeout: 'ceiling' }, turn: { status: 'interrupted', finalAnswer: '' }, tools: [], workflowResult: null },
    }), 'I changed two files.');
    assert.equal(ended.chat, 'error');
    assert.match(ended.answer, /^I changed two files\.\n\n[^]*Task failed: /);
  });

  it('is an error with exit code 0 too', async (t) => {
    let ended = await settle(t, { status: 'error', error: 'turn failed', result: { response: '', errors: ['turn failed'], exitCode: 0 } });
    assert.equal(ended.chat, 'error');
    assert.match(ended.answer, /Task failed: turn failed/);
  });

  it('is done when the pool only cleaned up a process that had answered', async (t) => {
    let ended = await settle(t, { status: 'done', result: { response: 'Done.', errors: [], exitCode: 143, answeredBeforeStop: true } });
    assert.deepEqual([ended.answer, ended.chat], ['Done.', 'done']);
  });

  for (let errors of [[], ['tool a failed', 'tool b failed']]) {
    it(`says that a run gave no answer (${errors.length} tool errors), with one status before and after a read`, async (t) => {
      let ended = await settle(t, { status: 'done', result: { response: '', errors, exitCode: 0 } });
      assert.deepEqual([ended.answer, ended.chat, ended.task], [NO_ANSWER, 'done', 'done']);
      assert.deepEqual(await ended.afterReading(), { answer: NO_ANSWER, chat: 'done', task: 'done' });
    });
  }

  it('takes one final end of a task, also after a soft timeout', (t) => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-router-late-'));
    let sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
    });
    t.after(() => {
      sg.flush();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    let router = new TaskRouter({ stateGraph: sg, broadcastMonitor() {} });
    let end = (taskId, type, softTimeout, response) => router.route({
      params: { taskId, type, data: { response, meta: { status: type, softTimeout } } },
    });
    let final = 'RECOVERY_DECISION: {"runId":"one"}';
    sg.set('tasks/late', { status: 'running', softTimeout: true }, 'test');
    end('late', 'done', false, final);
    assert.deepEqual([sg.get('tasks/late').softTimeout, sg.get('tasks/late').recoveryFinal], [false, final]);
    end('late', 'error', false, '');
    assert.equal(sg.get('tasks/late').status, 'done');
    // A stop of a task past its soft timeout is its end: a result that comes later changes nothing.
    end('stopped', 'cancelled', true, '');
    end('stopped', 'done', false, final);
    assert.deepEqual([sg.get('tasks/stopped').status, sg.get('tasks/stopped').recoveryFinal], ['cancelled', undefined]);
  });
});
