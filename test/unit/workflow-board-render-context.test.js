import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  archivedBoardProjects,
  nextBoardVisibilityChange,
} from '../../web/panels/WorkflowBoard/workflow-board-visibility.js';
import { buildWorkflowBoardGraphModel } from '../../web/services/board-graph.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';

import {
  buildWorkflowBoardProjectionFromContext,
  createWorkflowBoardRenderContext,
  workflowBoardGraphTopologySignature,
  workflowBoardRenderScopeKey,
} from '../../web/panels/WorkflowBoard/workflow-board-render-context.js';

function buildBoard() {
  let alpha = {
    id: 'alpha',
    title: 'Alpha',
    columnId: 'ready',
    entityRefs: { goalId: 'goal-a', chatId: 'chat-a' },
    raw: { lifecycle: 'queued', queue: { position: 1 } },
  };
  let beta = {
    id: 'beta',
    title: 'Beta',
    columnId: 'ready',
    entityRefs: { goalId: 'goal-a', chatId: 'chat-a' },
    dependsOn: [{ cardId: 'alpha' }],
  };
  let hiddenGoal = {
    id: 'hidden-goal',
    title: 'Hidden goal',
    columnId: 'ready',
    entityRefs: { goalId: 'goal-b', chatId: 'chat-a' },
    dependsOn: [{ cardId: 'alpha' }],
  };
  let hiddenChat = {
    id: 'hidden-chat',
    title: 'Hidden chat',
    columnId: 'done',
    entityRefs: { goalId: 'goal-a', chatId: 'chat-b' },
  };
  return {
    id: 'board-1',
    version: 7,
    transitions: [{ from: 'ready', to: 'done', gate: 'audit_pass_or_explicit_waiver' }],
    columns: [
      { id: 'ready', title: 'Ready', cards: [alpha, beta, hiddenGoal] },
      { id: 'done', title: 'Done', cards: [hiddenChat] },
    ],
    cards: [alpha, beta, hiddenGoal, hiddenChat],
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

describe('workflow board render context', () => {
  it('builds one filtered snapshot with visible cards, indexes, columns, and downstream counts', () => {
    let context = createWorkflowBoardRenderContext(buildBoard(), {
      scope: 'project',
      projectId: 'agent-portal',
      goalId: 'goal-a',
      chatId: 'chat-a',
    });

    assert.deepEqual(context.visibleCards.map(card => card.id), ['alpha', 'beta']);
    assert.deepEqual(context.columns.map(column => [column.id, column.cards.map(card => card.id)]), [
      ['ready', ['alpha', 'beta']],
      ['done', []],
    ]);
    assert.equal(context.cardsById.get('hidden-goal').title, 'Hidden goal');
    assert.equal(context.visibleCardById.has('hidden-goal'), false);
    assert.equal(context.columnById.get('ready').title, 'Ready');
    assert.equal(context.downstreamDependencyCounts.get('alpha'), 1);
    assert.equal(context.downstreamDependencyCounts.has('hidden-goal'), false);
  });

  it('projects the same filtered snapshot into the graph adapter shape', () => {
    let context = createWorkflowBoardRenderContext(buildBoard(), { goalId: 'goal-a', chatId: 'chat-a' });
    let projection = buildWorkflowBoardProjectionFromContext(context);

    assert.equal(projection.schema, 'workflow-board-projection/v2');
    assert.equal(projection.version, 7);
    assert.deepEqual(projection.cards.map(card => card.id), ['alpha', 'beta']);
    assert.deepEqual(projection.columns.map(column => [column.id, column.cards.map(card => card.id)]), [
      ['ready', ['alpha', 'beta']],
      ['done', []],
    ]);
    assert.equal(projection.cards.find(card => card.id === 'alpha').lifecycle, 'queued');
    assert.deepEqual(projection.cards.find(card => card.id === 'alpha').queue, { position: 1 });
    assert.deepEqual(projection.board.transitions, [
      { from: 'ready', to: 'done', gate: 'audit_pass_or_explicit_waiver' },
    ]);
  });

  it('uses all scope fields in the render-context cache key', () => {
    assert.notEqual(
      workflowBoardRenderScopeKey({ scope: 'project', projectId: 'a', goalId: 'g1', chatId: 'c1' }),
      workflowBoardRenderScopeKey({ scope: 'project', projectId: 'a', goalId: 'g2', chatId: 'c1' }),
    );
    assert.equal(
      workflowBoardRenderScopeKey({ scope: 'project', projectId: 'a', goalId: 'g1', chatId: 'c1' }),
      workflowBoardRenderScopeKey({ scope: 'project', projectId: 'a', goalId: 'g1', chatId: 'c1' }),
    );
  });

  it('keeps graph topology signatures stable for status-only card refreshes', () => {
    let board = buildBoard();
    let changed = clone(board);
    changed.cards[0] = {
      ...changed.cards[0],
      status: 'running',
      updatedAt: 123,
      ticker: { label: 'Running tests', kind: 'state' },
      raw: {
        ...changed.cards[0].raw,
        status: 'running',
        latestEvent: { id: 'event-1' },
      },
    };
    changed.columns[0].cards[0] = changed.cards[0];

    let scope = { goalId: 'goal-a', chatId: 'chat-a' };
    assert.equal(
      workflowBoardGraphTopologySignature(createWorkflowBoardRenderContext(board, scope)),
      workflowBoardGraphTopologySignature(createWorkflowBoardRenderContext(changed, scope)),
    );
  });

  it('invalidates graph topology signatures for dependency and board-topology changes', () => {
    let base = createWorkflowBoardRenderContext(buildBoard(), { goalId: 'goal-a', chatId: 'chat-a' });
    let baseSignature = workflowBoardGraphTopologySignature(base);

    let dependencyChanged = clone(buildBoard());
    dependencyChanged.cards[1].dependsOn = [{ cardId: 'alpha', releaseWhen: 'audit_passed' }];
    dependencyChanged.columns[0].cards[1] = dependencyChanged.cards[1];
    assert.notEqual(
      workflowBoardGraphTopologySignature(createWorkflowBoardRenderContext(dependencyChanged, { goalId: 'goal-a', chatId: 'chat-a' })),
      baseSignature,
    );

    let columnChanged = clone(buildBoard());
    columnChanged.cards[1].columnId = 'done';
    columnChanged.columns[0].cards = [columnChanged.cards[0]];
    columnChanged.columns[1].cards = [columnChanged.cards[1]];
    assert.notEqual(
      workflowBoardGraphTopologySignature(createWorkflowBoardRenderContext(columnChanged, { goalId: 'goal-a', chatId: 'chat-a' })),
      baseSignature,
    );

    let transitionChanged = clone(buildBoard());
    transitionChanged.transitions = [{ from: 'done', to: 'ready', gate: 'rework_authorized' }];
    assert.notEqual(
      workflowBoardGraphTopologySignature(createWorkflowBoardRenderContext(transitionChanged, { goalId: 'goal-a', chatId: 'chat-a' })),
      baseSignature,
    );
  });
});


describe('workflow board visibility', () => {
  let now = Date.parse('2026-12-26T12:00:00Z');
  let day = 24 * 60 * 60 * 1000;

  function visibilityBoard() {
    let cards = [
      {
        id: 'old',
        terminal: true,
        settledAt: now - 8 * day,
      },
      {
        id: 'week',
        terminal: true,
        settledAt: now - 7 * day,
      },
      {
        id: 'day',
        terminal: true,
        settledAt: now - day,
      },
      {
        id: 'active',
        terminal: false,
        settledAt: now - 20 * day,
      },
      {
        id: 'paused',
        terminal: true,
        lifecycle: 'paused',
        settledAt: now - 20 * day,
      },
      {
        id: 'blocked',
        terminal: false,
        lifecycle: 'blocked',
      },
      {
        id: 'waiting',
        terminal: true,
        waiting: {
          kind: 'human',
        },
        settledAt: now - 20 * day,
      },
      {
        id: 'archived',
        terminal: true,
        settledAt: now - 1000,
        projectId: 'q',
      },
      {
        id: 'control',
        terminal: true,
        settledAt: now - 1000,
      },
      {
        id: 'reopened',
        terminal: false,
        projectId: 'q',
        settledAt: null,
      },
      {
        id: 'unknown',
        terminal: true,
      },
    ].map(card => ({
      columnId: 'work',
      projectId: 'p',
      entityRefs: {
        goalId: 'a',
        chatId: 'chat',
      },
      ...card,
    }));
    return normalizeWorkflowBoardPayload({
      projection: {
        board: {
          id: 'board',
        },
        columns: [
          {
            id: 'work',
            title: 'Work',
            cards,
          },
        ],
      },
    });
  }

  it('filters inclusive boundaries while retaining unfinished and unknown work', () => {
    let board = visibilityBoard();
    let visible = visibility => createWorkflowBoardRenderContext(board, {}, {
      visibility,
      now,
    });
    let ids = context => context.visibleCards.map(card => card.id);
    let current = [
      'active',
      'paused',
      'blocked',
      'waiting',
    ];
    assert.deepEqual(ids(visible('active')), [
      'day',
      ...current,
      'archived',
      'control',
      'reopened',
      'unknown',
    ]);
    assert.deepEqual(ids(visible('day')), ids(visible('active')));
    assert.deepEqual(ids(visible('week')), [
      'week',
      'day',
      ...current,
      'archived',
      'control',
      'reopened',
      'unknown',
    ]);
    assert.equal(visible('all').visibleCards.length, 11);
    for (let view of [
      'active',
      'day',
      'week',
      'all',
    ]) {
      let context = visible(view);
      assert.equal(context.columns[0].count, context.visibleCards.length);
      assert.deepEqual(context.columns[0].cards.map(card => card.id), ids(context));
      assert.deepEqual(buildWorkflowBoardProjectionFromContext(context).cards.map(card => card.id), ids(context));
    }
  });

  it('uses project archive state and responds to restore and reopening', () => {
    let board = visibilityBoard();
    let projects = [
      {
        id: 'p',
      },
      {
        id: 'q',
        archivedAt: now,
      },
    ];
    let visible = () => createWorkflowBoardRenderContext(board, {}, {
      visibility: 'active',
      now,
      archivedProjects: archivedBoardProjects(projects),
    }).visibleCards.map(card => card.id);
    assert.ok(!visible().includes('archived'));
    assert.ok(visible().includes('control'));
    assert.ok(visible().includes('reopened'));
    projects[1].archivedAt = null;
    assert.ok(visible().includes('archived'));
    projects[1].archivedAt = now;
    board.cards.find(card => card.id === 'archived').terminal = false;
    assert.ok(visible().includes('archived'));
    assert.deepEqual(createWorkflowBoardRenderContext(board, {
      projectId: 'q',
      goalId: 'a',
      chatId: 'chat',
    }, {
      visibility: 'all',
      now,
    }).visibleCards.map(card => card.id), [
      'archived',
      'reopened',
    ]);
  });

  it('keeps uncertain archived work visible using its referenced project', () => {
    let board = visibilityBoard();
    let card = board.cards.find(item => item.id === 'archived');
    card.projectId = '';
    card.entityRefs.projectId = 'q';
    card.terminal = true;
    let archivedProjects = archivedBoardProjects([
      {
        id: 'q',
        archivedAt: now,
      },
    ]);
    let context = () => createWorkflowBoardRenderContext(board, {
      projectId: 'q',
    }, {
      visibility: 'active',
      now,
      archivedProjects,
    });
    assert.ok(!context().visibleCardById.has('archived'));
    card.settledAt = null;
    card.raw.settledAt = null;
    assert.ok(context().visibleCardById.has('archived'));
  });

  it('expires unchanged snapshots after inclusive boundaries when switching views', () => {
    let board = visibilityBoard();
    assert.equal(nextBoardVisibilityChange(board.cards, 'active', now), now + 1);
    assert.equal(nextBoardVisibilityChange(board.cards, 'day', now), now + 1);
    assert.equal(nextBoardVisibilityChange(board.cards, 'week', now), now + 1);
    assert.equal(nextBoardVisibilityChange(board.cards, 'all', now), null);
    for (let view of [
      'active',
      'day',
      'week',
    ]) {
      let context = createWorkflowBoardRenderContext(board, {}, {
        visibility: view,
        now: now + 1,
      });
      assert.ok(!context.visibleCardById.has(view === 'week' ? 'week' : 'day'));
    }
    assert.ok(createWorkflowBoardRenderContext(board, {}, {
      visibility: 'all',
      now,
    }).visibleCardById.has('old'));
  });

  function familyBoard(child) {
    return normalizeWorkflowBoardPayload({
      projection: {
        board: {
          id: 'board',
        },
        columns: [
          {
            id: 'work',
            title: 'Work',
            cards: [
              {
                id: 'idea',
                terminal: true,
                settledAt: now - 20 * day,
              },
              {
                id: 'part',
                parentCardId: 'idea',
                terminal: true,
                settledAt: now - 10 * day,
              },
              {
                id: 'child',
                parentCardId: 'part',
                ...child,
              },
            ],
          },
        ],
      },
    });
  }

  it('keeps the settled parents of unfinished work with their graph links', () => {
    let view = child => {
      let context = createWorkflowBoardRenderContext(familyBoard(child), {}, {
        visibility: 'active',
        now,
      });
      let graph = buildWorkflowBoardGraphModel(buildWorkflowBoardProjectionFromContext(context));
      return {
        ids: context.visibleCards.map(card => card.id),
        links: graph.metadata.decompositionCount,
      };
    };
    assert.deepEqual(view({
      terminal: false,
    }), {
      ids: [
        'idea',
        'part',
        'child',
      ],
      links: 2,
    });
    assert.deepEqual(view({
      terminal: true,
      settledAt: now - 2 * day,
    }), {
      ids: [],
      links: 0,
    });
  });

  it('keeps a settled card whose run still works', () => {
    let context = createWorkflowBoardRenderContext(familyBoard({
      terminal: true,
      settledAt: now - 2 * day,
      runs: [
        {
          id: 'late-run',
          status: 'running',
        },
      ],
    }), {}, {
      visibility: 'active',
      now,
    });
    assert.ok(context.visibleCardById.has('child'));
  });
});
