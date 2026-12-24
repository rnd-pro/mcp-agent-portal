// A tracker queue on a JSON task file, its board dispatcher and MAIN, over the orchestration board harness.
import fs from 'node:fs';
import path from 'node:path';

import { createBoardHarness } from './orchestration-board.js';
import { createBoardDispatcher } from '../../../src/node/tracker-queue/board-dispatcher.js';
import { queueInputFields } from '../../../src/node/tracker-queue/input-revision.js';
import { createJsonFileTaskSource } from '../../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './tracker-host.js';

export const COALESCE_MS = 1_000;

const CARD_FIELDS = {
  acceptance: 'acceptance',
  priority: 'priority',
  related: 'related',
  project: 'project',
  resultDocument: 'result',
};

/**
 * Route root cards to MAIN and register a project for its children.
 * @param {ReturnType<typeof createTrackerHarness>} harness
 * @param {string} projectId
 */
export function useMainCoordinator({ service, sg, dir }, projectId) {
  let cwd = path.join(dir, projectId);
  fs.mkdirSync(cwd, { recursive: true });
  sg.commit([
    {
      op: 'set',
      path: `projects/${projectId}`,
      value: {
        name: projectId,
        path: cwd,
      },
    },
  ], 'test');
  service.updateWorkflowColumn({
    columnId: 'ready',
    patch: {
      automation: {
        coordinator: 'main',
      },
    },
  });
}

/**
 * @param {object} options
 * @param {object[]} options.rows
 * @param {string} [options.dir] reuse a state directory (a restart)
 * @param {string[]} [options.contextFields] row fields appended to the card description
 * @param {string} [options.stageField] the row field that shows the stage
 * @param {string[]} [options.autoStatuses] tracker statuses that run without intake approval
 * @param {object} [options.queueOptions] tracker queue options replacing the defaults here
 */
export function createTrackerHarness({ rows, dir, contextFields = [], autoStatuses = ['ready'], queueOptions = {}, stageField = '' }) {
  let harness = createBoardHarness(dir ? {
    dir,
    load: true,
  } : {});
  let file = path.join(harness.dir, 'tasks.json');
  if (!dir) {
    fs.writeFileSync(file, JSON.stringify({
      rows: rows.map(row => ({
        assignee: 'w1',
        status: 'Ready',
        claim: '',
        session: '',
        notification: '',
        output: '',
        ...row,
      })),
    }));
  }
  let source = createJsonFileTaskSource({
    path: file,
  });
  let fields = {
    notification: 'notification',
    output: 'output',
    stage: stageField,
  };
  let patches = {
    claimedPatch: {
      status: 'In progress',
    },
    donePatch: {
      status: 'Done',
    },
    waitingPatch: {
      status: 'Waiting for user',
    },
  };
  let dispatcher = createBoardDispatcher({
    service: harness.service,
    sourceId: source.id,
    owner: 'w1',
    autoRun: {
      statuses: autoStatuses,
    },
    contextFields,
    inputFields: queueInputFields({
      fields,
      contextFields,
      cardFields: CARD_FIELDS,
      ...patches,
      ...queueOptions,
    }),
    stageField,
    cardFields: CARD_FIELDS,
  });
  let alerts = [];
  let queueClock = {
    value: 100_000,
  };
  let queue = createTrackerQueue({
    readBudget: trackerBudget,
    source,
    dispatcher,
    workerId: 'w1',
    installationId: 'inst-1',
    stateDir: path.join(harness.dir, 'queue'),
    fields,
    contextFields,
    cardFields: CARD_FIELDS,
    ...patches,
    coalesceMs: COALESCE_MS,
    concurrency: 4,
    onAlert: alert => alerts.push(alert),
    now: () => queueClock.value,
    ...queueOptions,
  });

  function readRows() {
    return JSON.parse(fs.readFileSync(file, 'utf8')).rows;
  }

  // A person editing the row in the tracker.
  function editRow(id, patch) {
    let rowsNow = readRows().map(row => (row.id === id ? {
      ...row,
      ...patch,
    } : row));
    fs.writeFileSync(file, JSON.stringify({
      rows: rowsNow,
    }));
  }

  // A person moving the row to the history tab; `keep` leaves a copy on the task tab.
  let archived = [];
  function archiveRow(id, patch = {}, { keep = false } = {}) {
    let row = readRows().find(item => item.id === id);
    archived.push({
      rowKey: String(archived.length + 2),
      fields: {
        ...row,
        ...patch,
      },
    });
    source.listWithHistory = async () => ({
      rows: await source.listRows(),
      history: {
        name: 'History',
        configured: true,
        state: 'read',
        columns: ['id'],
        rows: archived,
      },
    });
    if (keep) return;
    fs.writeFileSync(file, JSON.stringify({
      rows: readRows().filter(item => item.id !== id),
    }));
  }

  async function poll(advanceMs = 10) {
    queueClock.value += advanceMs;
    return queue.poll();
  }

  // An edit acted on: the first poll sees it, the next one after the coalescing window applies it.
  async function settle() {
    await poll();
    return poll(COALESCE_MS + 1);
  }

  function events(predicate = () => true) {
    return Object.values(harness.sg.get('workflowTransitions') ?? {}).filter(predicate);
  }

  function records(type, cardId = null) {
    return events(event => !cardId || event.cardId === cardId)
      .flatMap(event => (event.sideEffects ?? []).filter(effect => effect.type === type));
  }

  // A board move outside the stages (a person or the release tail closing the card).
  function moveCard(cardId, columnId) {
    let card = harness.service.getCard(cardId);
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowCards/${cardId}`,
        value: {
          ...card,
          columnId,
          lifecycle: 'idle',
          version: card.version + 1,
        },
      },
      {
        op: 'set',
        path: `workflowTransitions/move-${cardId}-${card.version}`,
        value: {
          id: `move-${cardId}-${card.version}`,
          eventType: 'transition',
          boardId: card.boardId,
          cardId,
          fromColumnId: card.columnId,
          toColumnId: columnId,
          actor: 'test',
          mode: 'manual',
          status: 'accepted',
          sideEffects: [],
          createdAt: harness.clock.value++,
        },
      },
    ], 'test');
  }

  return {
    ...harness,
    file,
    source,
    dispatcher,
    queue,
    alerts,
    readRows,
    row: id => readRows().find(row => row.id === id),
    editRow,
    archived,
    archiveRow,
    poll,
    settle,
    events,
    records,
    moveCard,
  };
}
