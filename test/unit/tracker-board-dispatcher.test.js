import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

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
    assert.equal(report.stage, 'Waiting: capacity');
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

  function rollupDispatcher(card, { descendants = [], waits = {}, runs = [] } = {}) {
    let board = {
      id: 'board-1',
      columns,
    };
    let service = {
      getCard: () => card,
      ensureBoard: () => board,
      descendantCardsOf: () => descendants,
      getRunsForCard: () => runs,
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
