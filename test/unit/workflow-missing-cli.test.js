import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { classifyAdmissionRefusal } from '../../src/node/admission-refusal.js';
import { cardPauses, OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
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

const HOST_FULL = refusal('Host is constrained (cpu: load 1.6 per CPU). Task not started.', {
  notStarted: true,
  reason: 'host_cpu',
  message: 'Host is constrained (cpu: load 1.6 per CPU). Task not started.',
});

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
  let stages;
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
            stages.push(payload.arguments.stage);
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
    stages = [];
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
        'claude',
      ]);

      answer = () => null;
      await pass(11);
      assert.equal(service.getCard('card').lifecycle, 'running');
      assert.deepEqual(missingClis(), []);
    });
  }

  function watchOutages() {
    let tracker = createBoardNotificationTracker();
    let told = [];
    let observe = () => told.push(...tracker.observe(service.getBoardProjection({}))
      .filter(event => event.id.startsWith('missing-cli:')));
    observe();
    return {
      told,
      observe,
    };
  }

  it('tells one outage once, whatever the number of cards, and again only after starts worked', async () => {
    let { told, observe } = watchOutages();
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

  it('keeps one outage and its delay while the host is full now and then', async () => {
    let { told, observe } = watchOutages();
    let refused = [];
    let hostAsked = 0;
    answer = () => {
      hostAsked += 1;
      if (hostAsked % 2 === 0) return HOST_FULL;
      refused.push(minute);
      return MISSING_CLI;
    };
    addCard('one', 'in-progress');
    addCard('two', 'in-progress');
    for (let index = 0; index < 120; index++) {
      await pass(1);
      observe();
      assert.equal(stageOf('one'), `Waiting: ${NOTICE}`, `minute ${minute}`);
    }
    assert.equal(told.length, 1);
    assert.ok(hostAsked > refused.length, 'the host was full in between');
    assert.ok(refused.length <= 40, `${refused.length} tries in two hours`);
    assert.ok(refused.filter(at => at > 60).length <= 14, 'the delay kept growing');

    answer = () => null;
    await pass(12);
    observe();
    assert.deepEqual(missingClis(), []);
    assert.equal(service.getCard('one').lifecycle, 'running');
  });

  it('holds back only the cards of the missing CLI in one pass', async () => {
    addCard('claude', 'in-progress');
    addCard('codex', 'in-progress', {
      provider: 'codex',
    });
    answer = args => (args.provider === 'claude' ? MISSING_CLI : null);
    await pass(1);
    assert.equal(service.cardWaiting('claude').cause, 'cli_missing');
    assert.equal(service.getCard('codex').lifecycle, 'running');
  });

  it('ends the outage of a paused card with the first start, keeps its pause and tells the next outage', async () => {
    let { told, observe } = watchOutages();
    addCard('paused', 'in-progress');
    await pass(3);
    observe();
    await service.controlWorkItem({
      cardId: 'paused',
      action: 'pause',
      reason: OWNER_PAUSE_REASON,
    });
    assert.deepEqual(missingClis(), [], 'a card the owner paused waits for the owner');

    answer = () => null;
    addCard('other', 'in-progress');
    await pass(2);
    observe();
    assert.equal(service.getCard('other').lifecycle, 'running');
    assert.notEqual(service.cardWaiting('paused')?.cause, 'cli_missing');
    assert.doesNotMatch(stageOf('paused'), /not found/);
    assert.deepEqual(cardPauses(service.getCard('paused')), [
      OWNER_PAUSE_REASON,
    ]);

    answer = () => MISSING_CLI;
    addCard('later', 'in-progress');
    await pass(1);
    observe();
    assert.equal(told.length, 2);
  });

  it('shows no outage on a paused board', async () => {
    addCard('card', 'in-progress');
    await pass(1);
    let setMode = mode => service.updateWorkflowBoard({
      patch: {
        mode,
      },
      actor: 'test',
      reason: 'test',
    });
    setMode('paused');
    assert.deepEqual(missingClis(), []);
    setMode('autonomous');
    assert.deepEqual(missingClis(), [
      'claude',
    ]);
  });

  it('fails a terminal refusal at once', async () => {
    let cause = 'Provider "claude" is disabled on this installation.';
    answer = () => refusal(cause, {
      notStarted: true,
      terminal: true,
      reason: 'provider_disabled',
      message: cause,
    });
    addCard('card', 'in-progress');
    await pass(3);
    // The refusal goes to the orchestrator at once; no second worker is tried.
    assert.deepEqual(stages, [
      'execute',
      'orchestrate',
    ]);
    assert.equal(service.getRunsForCard('card')[0].status, 'failed');
    assert.notEqual(service.cardWaiting('card')?.reason, 'capacity');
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

  it('does not read a quoted message as a missing CLI', () => {
    assert.equal(classifyAdmissionRefusal(`The worker reported: ${MISSING}`), null);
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
