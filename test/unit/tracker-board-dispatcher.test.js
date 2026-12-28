import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { deriveWorkflowWaiting } from '../../src/iso/workflow-board.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';

// A close column reports its result once: the finish message names the commit (or the reason for none) and
// replaces the earlier answer on the row; receipts and answers are never folded into it.
describe('board dispatcher close column', () => {
  function closeDispatcher(card, closeKind = 'done') {
    let board = {
      id: 'board-1',
      columns: [{ id: 'done', title: 'Done', automation: { action: 'close', closeKind } }],
    };
    let service = {
      getCard: () => card,
      ensureBoard: () => board,
      descendantCardsOf: () => [],
      pendingResult: () => null,
      getRunsForCard: () => [],
      cardWaiting: () => null,
    };
    return createBoardDispatcher({
      service,
      boardId: board.id,
      columnId: 'done',
      sourceId: 'tracker',
    });
  }

  function cardIn(metadata) {
    return {
      id: 'tracker-t-1',
      boardId: 'board-1',
      columnId: 'done',
      metadata,
      entityRefs: {},
    };
  }

  function committedMetadata(sha) {
    return {
      commitDecision: {
        decision: 'committed',
        commits: [sha],
      },
      publication: {
        branch: 'agent-portal/card-t-1',
        baseRef: 'main',
        commits: [{
          sha,
          at: 1,
        }],
      },
    };
  }

  it('does not fold a receipt into the finish notification', async () => {
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'receipt-3',
        text: 'Input revision 3 received; the orchestrator answers when the running stage ends.',
      },
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.state, 'done');
    assert.equal(report.notification, undefined);
  });

  it('writes the commit ID as the finish notification in place of the earlier answer', async () => {
    let sha = 'a'.repeat(40);
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Shipped with the logo.',
      },
      ...committedMetadata(sha),
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.commitId, sha);
    assert.equal(report.notification, `Commit: ${sha}`);
    let repeated = await dispatcher.status('tracker-t-1');
    assert.equal(repeated.notification, report.notification);
  });

  it('writes the no-commit reason as the finish notification', async () => {
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Shipped with the logo.',
      },
      commitDecision: {
        decision: 'no_commit',
        reason: 'Docs only.',
      },
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.commitId, '');
    assert.equal(report.notification, 'No commit: Docs only.');
  });

  it('keeps the failure notice and the commit in one finish notification', async () => {
    let sha = 'b'.repeat(40);
    let card = cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Retry next week.',
      },
      escalation: { lastEscalation: { detail: 'The delegated work was rejected.' } },
      ...committedMetadata(sha),
    });
    let dispatcher = closeDispatcher(card, 'rejected');
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.state, 'failed');
    assert.equal(report.notification, `Failed: The delegated work was rejected. Commit: ${sha}`);
  });

  it('keeps the full failure detail in the notice and shortens only the one-line reason', async () => {
    let detail = `${'The delegated work was rejected by the reviewer. '.repeat(4)}\nSee the audit log.`;
    let card = cardIn({ escalation: { lastEscalation: { detail } } });
    let dispatcher = closeDispatcher(card, 'rejected');
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.notification, `Failed: ${detail}`);
    assert.ok(!report.reason.includes('\n'));
    assert.ok(report.reason.length <= 120);
  });

  it('finishes without a notification when no commit or failure is recorded', async () => {
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Shipped with the logo.',
      },
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.notification, undefined);
  });
});

describe('board dispatcher progress snapshot', () => {
  let columns = [
    { id: 'queue', title: 'Queue', automation: { action: 'orchestrate', trigger: 'on_enter' } },
    { id: 'execute', title: 'Execute', automation: { action: 'execute' } },
    { id: 'audit', title: 'Audit', automation: { action: 'audit' } },
    { id: 'done', title: 'Done', automation: { action: 'close', closeKind: 'done' } },
    { id: 'rejected', title: 'Rejected', automation: { action: 'close', closeKind: 'rejected' } },
    { id: 'decision', title: 'Decision', automation: { action: 'await_human' } },
  ];

  function snapshotDispatcher(card, { descendants = [], waiting = null } = {}) {
    let board = {
      id: 'board-1',
      columns,
    };
    let service = {
      getCard: () => card,
      ensureBoard: () => board,
      descendantCardsOf: () => descendants,
      pendingResult: () => null,
      getRunsForCard: () => [],
      cardWaiting: () => waiting,
    };
    return createBoardDispatcher({
      service,
      boardId: board.id,
      columnId: 'queue',
      sourceId: 'tracker',
    });
  }

  function cardIn(columnId) {
    return {
      id: 'tracker-t-1',
      boardId: 'board-1',
      columnId,
      title: 'Report',
      metadata: {},
      entityRefs: {},
    };
  }

  function childIn(id, columnId, title) {
    return {
      id,
      boardId: 'board-1',
      columnId,
      title,
    };
  }

  it('reports progress by the stage a single card is in', async () => {
    let progressIn = async columnId => (await snapshotDispatcher(cardIn(columnId)).status('tracker-t-1')).progress;
    assert.equal(await progressIn('queue'), 0);
    assert.equal(await progressIn('execute'), 40);
    assert.equal(await progressIn('audit'), 75);
  });

  it('reports the closed share of a decomposed card and its active child as the stage', async () => {
    let descendants = [
      childIn('c1', 'done', 'Schema'),
      childIn('c2', 'execute', 'API'),
      childIn('c3', 'rejected', 'Docs'),
      childIn('c4', 'audit', 'Tests'),
    ];
    let report = await snapshotDispatcher(cardIn('done'), { descendants }).status('tracker-t-1');
    assert.equal(report.state, 'running');
    assert.equal(report.progress, 50);
    assert.equal(report.stage, 'Execute: API');
  });

  it('reports the wait reason as the stage of a waiting card and keeps its progress', async () => {
    let report = await snapshotDispatcher(cardIn('execute'), { waiting: { reason: 'capacity' } }).status('tracker-t-1');
    assert.equal(report.state, 'waiting');
    assert.equal(report.progress, 40);
    assert.equal(report.stage, 'Waiting: capacity. Scheduler retries Execute when capacity is available.');
  });

  it('names the limited provider and the time a card waits for', async () => {
    let today = new Date();
    today.setHours(14, 30, 0, 0);
    let later = new Date(2100, 0, 2, 9, 5);
    let limit = (cause, message, dueAt) => ({ reason: 'capacity', cause, message, dueAt });
    for (let [waiting, stage] of [
      [limit('quota', '⏸️ claude quota window (five_hour) is used up until x.', today.getTime()), 'Waiting: Claude limit, resets 14:30'],
      [limit('cooldown', '⏸️ Provider "codex" cooldown active until x', later.getTime()), 'Waiting: Codex limit, next try 2100-01-02 09:05'],
      [limit('cooldown', '⏸️ Provider cooldown active until x', null), 'Waiting: Provider limit'],
      [limit('host_cpu', 'Host is constrained', null), 'Waiting: capacity (host_cpu)'],
      [
        { reason: 'backoff', dueAt: today.getTime() },
        'Waiting: Execute: backoff. Scheduler checks recovery at 14:30.',
      ],
    ]) {
      let report = await snapshotDispatcher(cardIn('execute'), { waiting }).status('tracker-t-1');
      let retry = waiting.reason === 'capacity'
        ? '. Scheduler retries Execute when capacity is available.' : '';
      assert.equal(report.stage, stage + retry);
      assert.equal(report.state, 'waiting');
      assert.equal(report.kind, waiting.reason);
    }
  });

  it('names the column a card rests in while it waits for the orchestrator', async () => {
    for (let [reason, columnId, title, progress] of [
      ['return', 'execute', 'Execute', 40],
      ['commit_decision', 'audit', 'Audit', 75],
    ]) {
      let report = await snapshotDispatcher(cardIn(columnId), { waiting: { reason } }).status('tracker-t-1');
      assert.equal(report.state, 'waiting');
      assert.equal(report.progress, progress);
      assert.equal(report.stage, `${title}: waiting for the orchestrator`);
    }
  });

  it('gives a card held in the decision lane a wait stage and no new percentage', async () => {
    let card = {
      ...cardIn('decision'),
      metadata: {
        escalation: { lastEscalation: { detail: 'Run cap reached.' } },
      },
    };
    let report = await snapshotDispatcher(card).status('tracker-t-1');
    assert.equal(report.progress, undefined);
    assert.equal(report.stage, 'Waiting: Run cap reached.');
  });

  it('reports the run-cap hold of a child on its closed card', async () => {
    let descendants = [
      childIn('c1', 'done', 'Schema'),
      {
        ...childIn('c2', 'decision', 'API'),
        metadata: {
          rootConvergenceBreached: { root: 'tracker-t-1' },
          escalation: { lastEscalation: { detail: 'Run cap reached; c2 is held for the owner.' } },
        },
      },
    ];
    let report = await snapshotDispatcher(cardIn('done'), { descendants }).status('tracker-t-1');
    assert.equal(report.state, 'waiting');
    assert.equal(report.kind, 'decision');
    assert.equal(report.progress, 50);
    assert.equal(report.stage, 'Waiting: Run cap reached; c2 is held for the owner.');
  });
});

describe('board dispatcher waiting rollup', () => {
  let columns = [
    { id: 'queue', title: 'Queue', automation: { action: 'orchestrate', trigger: 'on_enter' } },
    { id: 'execute', title: 'Execute', automation: { action: 'execute' } },
    { id: 'done', title: 'Done', automation: { action: 'close', closeKind: 'done' } },
    { id: 'decision', title: 'Decision', automation: { action: 'await_human' } },
  ];

  function rollupDispatcher(card, { descendants = [], waits = {}, runs = [], boards = {} } = {}) {
    let board = {
      id: 'board-1',
      columns,
    };
    let service = {
      getCard: () => card,
      ensureBoard: id => boards[id] ?? board,
      descendantCardsOf: () => descendants,
      pendingResult: () => null,
      getRunsForCard: id => runs.filter(run => (run.cardId ?? card.id) === id),
      cardWaiting: cardId => waits[cardId] ?? null,
    };
    return createBoardDispatcher({
      service,
      boardId: board.id,
      columnId: 'queue',
      sourceId: 'tracker',
    });
  }

  let parent = {
    id: 'tracker-t-1',
    boardId: 'board-1',
    columnId: 'execute',
    title: 'Report',
    metadata: {},
    entityRefs: {},
  };
  let schema = {
    id: 'c1',
    boardId: 'board-1',
    columnId: 'decision',
    title: 'Schema',
    metadata: {
      escalation: { lastEscalation: { detail: 'Use v2 or v3?' } },
    },
  };
  let docs = {
    id: 'c2',
    boardId: 'board-1',
    columnId: 'execute',
    title: 'Docs',
    metadata: {},
  };
  let tests = {
    id: 'c3',
    boardId: 'board-1',
    columnId: 'execute',
    title: 'Tests',
    metadata: {},
  };
  let runError = { reason: 'run_error', detail: 'Run lost; retry?' };

  it('reports the parent as waiting for a person while its open children wait on one', async () => {
    let report = await rollupDispatcher(parent, {
      descendants: [schema, docs],
      waits: { c2: runError },
    }).status('tracker-t-1');
    assert.equal(report.state, 'waiting');
    assert.equal(report.kind, 'decision');
    assert.equal(report.stage, 'Waiting: Schema: Use v2 or v3?; Docs: Run lost; retry?');
  });

  it('keeps the parent running while one open child can still run', async () => {
    let report = await rollupDispatcher(parent, {
      descendants: [schema, docs, tests],
      waits: { c2: runError },
    }).status('tracker-t-1');
    assert.equal(report.state, 'running');
    assert.equal(report.stage, 'Execute: Tests');
  });

  it('propagates a nested question through an idle split but preserves a live split run', async () => {
    let child = { ...schema, parentCardId: docs.id };
    let descendants = [docs, child, { ...tests, columnId: 'done' }];
    let report = await rollupDispatcher(parent, { descendants }).status(parent.id);
    assert.equal(report.kind, 'decision');
    assert.equal(report.reason, 'Schema: Use v2 or v3?');
    assert.equal(report.progress, 33);

    let runs = [{ cardId: docs.id, status: 'recovering' }];
    let resumed = await rollupDispatcher(parent, { descendants, runs }).status(parent.id);
    assert.equal(resumed.state, 'running');
    assert.equal(resumed.stage, 'Execute: Docs');
  });

  it('keeps a daemon recovery off the owner queue while a sibling needs a decision', async () => {
    let interrupted = { ...docs, recoveryFlags: ['needs_resume'] };
    let waits = { [docs.id]: deriveWorkflowWaiting(interrupted) };
    let descendants = [schema, interrupted];
    let report = await rollupDispatcher(parent, { descendants, waits }).status(parent.id);
    assert.equal(report.state, 'running');
    assert.equal(report.stage, 'Docs: Execute: run_error. Scheduler checks recovery on reconciliation.');
    let recovered = await rollupDispatcher(parent, {
      descendants,
      waits: { [docs.id]: { reason: 'paused' } },
    }).status(parent.id);
    assert.equal(recovered.reason, 'Schema: Use v2 or v3?');
  });

  it('uses the delegated board to count completions and detect rejection', async () => {
    let boards = {
      other: {
        columns: [
          { id: 'done', title: 'Checking', automation: { action: 'execute' } },
          { id: 'discard', automation: { action: 'close', closeKind: 'rejected' } },
        ],
      },
    };
    let root = { ...parent, columnId: 'done' };
    let child = { ...docs, boardId: 'other', columnId: 'done' };
    let descendants = [child, { ...tests, columnId: 'done' }];
    let report = await rollupDispatcher(root, { descendants, boards }).status(root.id);
    assert.equal(report.state, 'running');
    assert.equal(report.progress, 50);
    assert.equal(report.stage, 'Checking: Docs');
    child.columnId = 'discard';
    let closed = await rollupDispatcher(root, { descendants, boards }).status(root.id);
    assert.equal(closed.state, 'failed');
    assert.match(closed.reason, /c2/);
  });

  it('returns the parent to running when the waiting child resumes', async () => {
    let report = await rollupDispatcher(parent, {
      descendants: [{ ...schema, columnId: 'execute', metadata: {} }],
    }).status('tracker-t-1');
    assert.equal(report.state, 'running');
  });

  it('keeps the parent running while a child waits only on a dependency', async () => {
    let report = await rollupDispatcher(parent, {
      descendants: [docs],
      waits: { c2: { reason: 'dependency' } },
    }).status('tracker-t-1');
    assert.equal(report.state, 'running');
  });

  it('keeps the parent running while its own run is active', async () => {
    let report = await rollupDispatcher(parent, {
      descendants: [schema, docs],
      waits: { c2: runError },
      runs: [{ status: 'running' }],
    }).status('tracker-t-1');
    assert.equal(report.state, 'running');
  });

  it('shows an orchestrator guard without parking the row for the owner', async () => {
    let message = 'Run limit reached. Review pending work.';
    let waits = { c2: { reason: 'guard', owner: 'orchestrator', message } };
    let root = { ...parent, columnId: 'done' };
    let guarded = await rollupDispatcher(root, { descendants: [docs], waits }).status(root.id);
    assert.equal(guarded.state, 'waiting');
    assert.equal(guarded.kind, 'guard');
    assert.equal(guarded.reason, message);
    assert.equal(guarded.stage, `Waiting: ${message}`);

    let rootWaits = { ...waits, [parent.id]: waits.c2 };
    let question = await rollupDispatcher(parent, {
      descendants: [docs, schema],
      waits: rootWaits,
    }).status(parent.id);
    assert.equal(question.kind, 'decision');
    assert.equal(question.reason, 'Schema: Use v2 or v3?');
    let active = await rollupDispatcher(parent, {
      descendants: [docs, schema, tests],
      waits: rootWaits,
      runs: [{ cardId: tests.id, status: 'running' }],
    }).status(parent.id);
    assert.equal(active.state, 'running');
    assert.equal(active.stage, 'Execute: Tests');
  });

  it('reports the same wait for the same board whatever the child order', async () => {
    let first = await rollupDispatcher(parent, {
      descendants: [schema, docs],
      waits: { c2: runError },
    }).status('tracker-t-1');
    let reordered = await rollupDispatcher(parent, {
      descendants: [docs, schema],
      waits: { c2: runError },
    }).status('tracker-t-1');
    assert.deepEqual(reordered, first);
    let repeated = await rollupDispatcher(parent, {
      descendants: [schema, docs],
      waits: { c2: runError },
    }).status('tracker-t-1');
    assert.deepEqual(repeated, first);
  });
});
