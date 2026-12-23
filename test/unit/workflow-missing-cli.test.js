import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { cardReport } from '../../src/node/tracker-queue/board-progress.js';
import { createBoardNotificationTracker } from '../../web/common/board-notifier.js';

const MINUTE = 60_000;
const MISSING = '❌ Claude Code CLI is not installed or not in PATH.\n\n**To fix:**\n1. Install Claude Code CLI.';
const NOTICE = 'Claude Code CLI was not found. Install it, or restart the Portal if it is installed. Work resumes by itself.';

function refusal(text, admission) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text,
      },
    ],
    ...(admission ? { structuredContent: { admission } } : {}),
  };
}

const MISSING_CLI = refusal(MISSING, {
  notStarted: true,
  reason: 'cli_missing',
  message: MISSING,
  provider: 'claude',
  until: null,
  retryAfterMs: null,
  load: null,
});

describe('a missing agent CLI', () => {
  let dir;
  let graph;
  let clock;
  let minute;
  let starts;
  let answer;
  let service;

  function createService() {
    let sequence = 0;
    return createWorkflowBoardService({
      stateGraph: graph,
      now: () => clock++,
      makeId: prefix => `${prefix}-${clock}-${++sequence}`,
      projectRoot: dir,
      proxyManager: {
        chatWsServer: {
          taskChatMap: new Map(),
        },
        requestFromChild: async (server, _method, payload) => {
          if (payload?.name === 'delegate_task') {
            starts.push(minute);
            let refused = answer(payload.arguments);
            if (refused) return refused;
            return { content: [{ type: 'text', text: `Started task ${String(starts.length).padStart(8, '0')}-0000-4000-8000-000000000000` }] };
          }
          return { content: [{ type: 'text', text: '{"ok":true,"skeleton":{},"files":[]}' }] };
        },
      },
      defaultPrincipal: humanPrincipal({
        transport: {
          channel: 'loopback',
        },
        label: 'local-human',
      }),
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-missing-cli-'));
    graph = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
    });
    clock = 1e12;
    minute = 0;
    starts = [];
    answer = () => MISSING_CLI;
    service = createService();
    service.updateWorkflowBoard({
      patch: {
        mode: 'autonomous',
        automation: {
          globalParallelLimit: 99,
        },
      },
      actor: 'test',
      reason: 'test',
    });
  });

  afterEach(async () => {
    service.reconcileTick.stop();
    await graph.flushChatWrites();
    graph.flush();
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  function addCard(id, columnId, overrides = {}) {
    let { card } = service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId,
      owner: 'orchestrator',
      provider: 'claude',
      acceptanceCriteria: [
        'Done',
      ],
      actor: 'test',
      ...overrides,
    });
    // What a hand-off to these stages does: execute is queued, an audit is requested.
    if (columnId === 'in-progress') service.enqueueWorkItem(service.ensureBoard(), card, {});
    if (columnId === 'quality-audit') {
      graph.commit([{
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          metadata: {
            ...card.metadata,
            enteredColumnAt: clock,
            auditRequestedAt: clock,
          },
        },
      }], 'test');
    }
    return card;
  }

  async function pass(minutes) {
    for (let end = minute + minutes; minute < end;) {
      minute += 1;
      await service.reconcileTick.tickOnce();
      clock += MINUTE;
    }
  }

  let missingClis = () => service.getBoardProjection({}).queue.missingClis;
  let stageOf = id => cardReport(service, service.getCard(id)).stage;

  for (let columnId of ['ready', 'in-progress', 'quality-audit']) {
    it(`holds a card in ${columnId} without failure and starts it once the CLI is found`, async () => {
      addCard('card', columnId);
      await pass(60);
      assert.ok(starts.length >= 6 && starts.length <= 10, `started ${starts.length} times in an hour`);
      let gaps = starts.slice(1).map((at, index) => at - starts[index]);
      assert.ok(Math.max(...gaps) <= 11, `a gap of ${Math.max(...gaps)} minutes`);

      let card = service.getCard('card');
      assert.equal(card.columnId, columnId);
      assert.equal(card.lifecycle, 'queued');
      assert.equal(card.metadata.escalation, undefined);
      assert.equal(card.metadata.orchestratorReturns, undefined);
      assert.deepEqual(service.getRunsForCard('card').filter(run => run.status === 'failed'), []);
      let waiting = service.cardWaiting('card');
      assert.equal(waiting.cause, 'cli_missing');
      assert.equal(waiting.waitClass, 'owner');
      assert.equal(waiting.message, NOTICE);
      assert.deepEqual(missingClis(), [
        NOTICE,
      ]);

      answer = () => null;
      await pass(11);
      assert.equal(service.getCard('card').lifecycle, 'running');
      assert.deepEqual(missingClis(), []);
    });
  }

  it('tells one outage once, whatever the number of cards, and again only after starts worked', async () => {
    let tracker = createBoardNotificationTracker();
    let told = [];
    let observe = () => told.push(...tracker.observe(service.getBoardProjection({}))
      .filter(event => event.id.startsWith('missing-cli:')));
    observe();
    for (let id of ['one', 'two', 'three']) addCard(id, 'in-progress');
    for (let index = 0; index < 30; index++) {
      await pass(1);
      observe();
    }
    assert.deepEqual(told.map(event => event.message), [
      NOTICE,
    ]);
    for (let id of ['one', 'two', 'three']) assert.equal(stageOf(id), `Waiting: ${NOTICE}`);

    answer = () => null;
    let before = starts.length;
    await pass(12);
    observe();
    assert.equal(starts.length, before + 3, 'the first start frees the other cards');
    assert.deepEqual(missingClis(), []);
    assert.doesNotMatch(stageOf('one'), /not found/);

    answer = () => MISSING_CLI;
    addCard('later', 'in-progress');
    await pass(1);
    observe();
    assert.equal(told.length, 2);
  });

  it('frees the cards of a provider as soon as one of its runs starts, and no other card', async () => {
    addCard('claude', 'in-progress');
    addCard('codex', 'in-progress', {
      provider: 'codex',
    });
    answer = args => refusal(MISSING, {
      ...MISSING_CLI.structuredContent.admission,
      provider: args.provider,
    });
    await pass(20);
    let next = id => service.listQueueEntries(service.ensureBoard().id).find(entry => entry.cardId === id)?.notBefore;
    assert.ok(next('claude') > clock && next('codex') > clock, 'both wait for their next try');
    let codexTry = next('codex');
    answer = args => (args.provider === 'claude' ? null : MISSING_CLI);
    addCard('new', 'in-progress');
    await pass(2);
    assert.equal(service.getCard('claude').lifecycle, 'running');
    assert.equal(next('codex'), codexTry);
  });

  it('tries again at once after a restart of the Portal', async () => {
    addCard('card', 'in-progress');
    await pass(20);
    service = createService();
    service.reconcileTick.start();
    answer = () => null;
    await pass(1);
    assert.equal(service.getCard('card').lifecycle, 'running');
  });

  it('shows the cause on the task whose child cannot start', async () => {
    addCard('task', 'ideas');
    addCard('part', 'in-progress', {
      parentCardId: 'task',
    });
    graph.commit([{
      op: 'set',
      path: 'workflowCards/task',
      value: {
        ...service.getCard('task'),
        columnId: 'done',
      },
    }], 'test');
    await pass(2);
    assert.equal(stageOf('task'), `Waiting: ${NOTICE}`);
  });

  it('reads the message of an Agent Pool without the structured refusal', async () => {
    answer = () => refusal(MISSING);
    addCard('card', 'in-progress');
    await pass(1);
    assert.equal(service.cardWaiting('card').cause, 'cli_missing');
    assert.equal(service.cardWaiting('card').message, NOTICE);
  });

  it('leaves any other refusal a failure and names its cause after the audit retries', async () => {
    let cause = "❌ Agent 'ghost' could not be resolved.";
    answer = () => refusal(cause);
    addCard('execute', 'in-progress');
    addCard('audit', 'quality-audit');
    await pass(1);
    let [run] = service.getRunsForCard('execute');
    assert.equal(run.status, 'failed');
    assert.equal(run.error, cause);
    assert.ok(service.getCard('execute').recoveryFlags.includes('needs_audit'));
    assert.deepEqual(missingClis(), []);
    await pass(12);
    assert.match(service.getCard('audit').metadata.escalation.lastEscalation.detail, /did not start after 11 attempts: ❌ Agent 'ghost' could not be resolved/);
  });
});
