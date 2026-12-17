// Events of Portal tools in the calling run's chat: a consultation answer (request_consultation) and a Team
// Memory write through the agent servers. Synthetic fixtures only: the pool answer and the Google server are
// stubs, no Google call, no credentials. The chat is always the one of the verified task, so an event never
// reaches another chat or project (#50).
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { handleConsultationTool } from '../../src/node/proxy/consultation-tools.js';
import { consultationEvent } from '../../src/node/chat-events/consultation-events.js';
import { AGENT_ROUTE_META } from '../../src/node/google-workspace/agent-servers.js';
import {
  observeAgentWrites,
  recordTeamMemoryWrite,
  teamMemoryWriteEvent,
} from '../../src/node/chat-events/team-memory-writes.js';

const CONSULT_TASK = 'c0ffee00-0000-4000-8000-000000000001';
const MEMORY_DOC = 'fixture-memory-doc-0000000001';
const OTHER_DOC = 'fixture-other-doc-00000000001';
const CATALOG = new Map([
  [
    'skills/fixture/release-notes.md',
    MEMORY_DOC,
  ],
]);

/** A consult_peer answer in the shape Agent Pool returns (consultationAnswer). */
function consultAnswer(fields = {}) {
  let structured = {
    taskId: CONSULT_TASK,
    parentTaskId: 'task-a',
    status: 'done',
    verdict: 'SUGGEST_CHANGES',
    mode: 'review',
    resources: [
      'projectFiles',
    ],
    evidence: 'FIXTURE EVIDENCE TEXT',
    routing: {
      provider: 'claude',
      model: 'claude-sonnet-5',
      tier: 'standard',
      stage: 'consult',
    },
    response: '## Verdict: SUGGEST_CHANGES\nFIXTURE PEER RESPONSE',
    error: null,
    tokens: 1234,
    costUsd: 0.01,
    ...fields,
  };
  return {
    content: [
      {
        type: 'text',
        text: `Consultation ${structured.taskId} finished.`,
      },
    ],
    structuredContent: structured,
    ...(structured.status === 'done' ? {} : { isError: true }),
  };
}

function eventsOf(sg, chatId) {
  return sg.getChat(chatId).messages.filter(message => message.role === 'event');
}

describe('chat events of Portal tools', () => {
  let tmpDir;
  let sg;
  let chatA;
  let chatB;
  let broadcasts;
  let proxyManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-tool-events-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    chatA = sg.createChat({ name: 'Run A', agent: 'developer', projectId: 'project-a' }, 'test');
    chatB = sg.createChat({ name: 'Run B', agent: 'developer', projectId: 'project-b' }, 'test');
    // Chat A is followed by the chat socket, chat B only waits for its task.
    sg.updateChatTask(chatB.id, 'task-b');
    broadcasts = [];
    proxyManager = {
      stateGraph: sg,
      chatWsServer: {
        taskChatMap: new Map([
          [
            'task-a',
            chatA.id,
          ],
        ]),
      },
      broadcastMonitor: message => broadcasts.push(message.params.value),
      answers: [],
      async requestFromChild() {
        return this.answers.shift();
      },
    };
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function consult(answer, context = {}) {
    proxyManager.answers.push(answer);
    return handleConsultationTool(proxyManager, 'request_consultation', {
      context: 'c',
      proposal: 'p',
      projectId: 'project-b',
    }, {
      source: 'mcp-http',
      context: {
        verifiedTaskId: 'task-a',
        verifiedSlug: 'developer',
        ...context,
      },
      resolve: request => ({
        stage: request.stage,
        limits: {
          softSeconds: 60,
          hardSeconds: 120,
        },
      }),
    });
  }

  it('shows a consultation answer in the chat of the run that asked, with task, verdict, mode, route and tokens', async () => {
    let answer = consultAnswer();
    let result = await consult(answer);
    assert.equal(result, answer, 'the caller gets the pool answer unchanged');
    let [event] = eventsOf(sg, chatA.id);
    assert.equal(event.type, 'consultation');
    assert.equal(event.kind, 'consultation');
    assert.equal(event.class, 'observed');
    assert.equal(event.source, 'agent-pool');
    assert.equal(event.taskId, 'task-a');
    assert.equal(event.agent, 'developer');
    assert.equal(event.status, 'done');
    assert.deepEqual(event.details, {
      consultationTask: 'c0ffee00',
      verdict: 'SUGGEST_CHANGES',
      mode: 'review',
      provider: 'claude',
      model: 'claude-sonnet-5',
      tier: 'standard',
      totalTokens: 1234,
    });
    let stored = JSON.stringify(sg.getChat(chatA.id).messages);
    assert.ok(!stored.includes('FIXTURE PEER RESPONSE') && !stored.includes('FIXTURE EVIDENCE TEXT'), 'the peer response stays in the tool card');
    assert.deepEqual(eventsOf(sg, chatB.id), [], 'the project the agent named does not get the event');
    let consultant = sg.listChats().find(chat => chat.agent === 'consultant' && chat.parentChatId === chatA.id);
    assert.deepEqual(broadcasts, [chatA.id, consultant.id]);

    await consult(answer);
    assert.equal(sg.getChat(consultant.id).messages.filter(message => message.role === 'agent').length, 1);
    assert.equal(eventsOf(sg, chatA.id).length, 1, 'the same consultation is stored once');
  });

  it('keeps a failed consultation a failed result: the row has its status and no error text or verdict', async () => {
    await consult(consultAnswer({
      status: 'error',
      verdict: null,
      error: 'FIXTURE route violation: the peer used another model',
      tokens: null,
    }));
    let [event] = eventsOf(sg, chatA.id);
    assert.equal(event.status, 'error');
    assert.equal(event.details.verdict, null);
    assert.ok(!JSON.stringify(event).includes('FIXTURE route violation'));
  });

  it('stores nothing for refusals, other initiators, unknown tasks and plain answers', async () => {
    await consult({
      content: [
        {
          type: 'text',
          text: 'limit',
        },
      ],
      structuredContent: {
        refused: true,
        reason: 'consultation_limit',
        parentTaskId: 'task-a',
      },
      isError: true,
    });
    await consult(consultAnswer({ parentTaskId: 'task-b' }));
    await consult(consultAnswer(), { verifiedTaskId: 'task-gone' });
    await consult({
      content: [
        {
          type: 'text',
          text: 'Verdict: AGREE',
        },
      ],
    });
    assert.deepEqual(eventsOf(sg, chatA.id), []);
    assert.deepEqual(eventsOf(sg, chatB.id), []);
    assert.deepEqual(broadcasts, []);
  });

  it('does not let a failing record change the answer', async () => {
    proxyManager.answers.push(consultAnswer());
    let warn = console.warn;
    console.warn = () => {};
    try {
      let result = await handleConsultationTool(proxyManager, 'request_consultation', {
        context: 'c',
        proposal: 'p',
      }, {
        source: 'mcp-http',
        context: { verifiedTaskId: 'task-a' },
        resolve: () => ({ limits: { hardSeconds: 1 } }),
        record: async () => {
          throw new Error('disk full');
        },
      });
      assert.equal(result.structuredContent.verdict, 'SUGGEST_CHANGES');
    } finally {
      console.warn = warn;
    }
  });

  it('builds no consultation event without a consultation task', () => {
    assert.equal(consultationEvent({ structuredContent: { status: 'done' } }, { chatId: 'x' }), null);
    assert.equal(consultationEvent(null, { chatId: 'x' }), null);
  });

  it('reports successful calls of write tools that name a file, with the caller route and the write guard', async () => {
    let calls = [];
    let inner = {
      async request(method, params) {
        calls.push(method);
        if (method === 'tools/list') {
          return {
            tools: [
              {
                name: 'google_docs_read_doc',
                annotations: {
                  readOnlyHint: true,
                },
              },
              {
                name: 'google_docs_update_doc',
                annotations: {
                  readOnlyHint: false,
                },
              },
            ],
          };
        }
        if (params.arguments?.fail) {
          return {
            isError: true,
            content: [],
          };
        }
        return {
          content: [],
          structuredContent: {
            writeGuard: {
              fileId: params.arguments.documentId,
              before: '7',
              after: '8',
              confirmed: true,
            },
          },
        };
      },
    };
    let writes = [];
    let server = observeAgentWrites(inner, write => writes.push(write));
    let route = {
      verified: true,
      taskId: 'task-a',
      role: 'docs-writer',
    };
    let meta = {
      [AGENT_ROUTE_META]: route,
    };
    // A call before any listing lists the tools once to learn which ones write.
    await server.request('tools/call', { name: 'google_docs_update_doc', arguments: { documentId: MEMORY_DOC }, _meta: meta });
    await server.request('tools/call', { name: 'google_docs_read_doc', arguments: { documentId: MEMORY_DOC }, _meta: meta });
    await server.request('tools/call', { name: 'google_docs_update_doc', arguments: { documentId: MEMORY_DOC, fail: true }, _meta: meta });
    await server.request('tools/call', { name: 'google_docs_update_doc', arguments: { text: 'no file' }, _meta: meta });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.filter(method => method === 'tools/list').length, 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].tool, 'google_docs_update_doc');
    assert.equal(writes[0].fileId, MEMORY_DOC);
    assert.deepEqual(writes[0].route, route);
    assert.equal(writes[0].guard.after, '8');
  });

  it('shows a Team Memory write in the writing run\'s chat only, with path, tool, revisions and read-back', async () => {
    let write = {
      tool: 'google_docs_update_doc',
      fileId: MEMORY_DOC,
      route: {
        verified: true,
        taskId: 'task-b',
        role: 'docs-writer',
      },
      guard: {
        before: '7',
        after: '8',
        confirmed: true,
      },
      at: Date.UTC(2026, 11, 14, 7, 0, 0),
    };
    let catalogReads = 0;
    let options = {
      proxyManager,
      catalog: async () => {
        catalogReads += 1;
        return CATALOG;
      },
    };
    await recordTeamMemoryWrite(write, options);
    await recordTeamMemoryWrite(write, options);
    let events = eventsOf(sg, chatB.id);
    assert.equal(events.length, 1, 'a replayed write is stored once');
    assert.equal(events[0].type, 'team_memory_write');
    assert.equal(events[0].kind, 'memory');
    assert.equal(events[0].status, 'confirmed');
    assert.equal(events[0].agent, 'docs-writer');
    assert.deepEqual(events[0].details, {
      path: 'skills/fixture/release-notes.md',
      tool: 'google_docs_update_doc',
      previousRevision: '7',
      revision: '8',
      confirmed: true,
    });
    assert.ok(!JSON.stringify(events).includes(MEMORY_DOC), 'the document id is not stored in the event');
    assert.deepEqual(eventsOf(sg, chatA.id), []);
    assert.deepEqual(broadcasts, [chatB.id]);

    for (let other of [
      { ...write, fileId: OTHER_DOC },
      { ...write, route: { verified: false, taskId: null, role: null } },
      { ...write, route: null },
      { ...write, route: { verified: true, taskId: 'task-gone', role: 'docs-writer' } },
    ]) {
      await recordTeamMemoryWrite(other, options);
    }
    assert.equal(eventsOf(sg, chatA.id).length + eventsOf(sg, chatB.id).length, 1, 'other files and unverified or unknown runs store nothing');
    assert.equal(catalogReads, 3, 'the catalog is read only for a write of a run with a chat');
  });

  it('marks an unconfirmed write and a write without the revision guard', () => {
    let base = {
      tool: 'google_docs_update_doc',
      fileId: MEMORY_DOC,
      route: {
        verified: true,
        taskId: 'task-a',
      },
      at: 1,
    };
    let context = {
      path: 'agents/fixture.md',
      chatId: 'chat',
      taskId: 'task-a',
    };
    let unconfirmed = teamMemoryWriteEvent({ ...base, guard: { before: '1', after: null, confirmed: false } }, context);
    assert.equal(unconfirmed.status, 'unconfirmed');
    assert.equal(unconfirmed.details.confirmed, false);
    let unguarded = teamMemoryWriteEvent({ ...base, guard: null }, context);
    assert.equal(unguarded.status, 'done');
    assert.equal(unguarded.details.confirmed, null);
    assert.equal(unguarded.details.revision, null);
  });
});
