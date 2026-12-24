// The improvement proposals as rows of a Google Sheets tracker: one row per approved item and one for the card, never
// two, never over a person's edit, and never a task of the queue.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { rowTarget } from '../../src/node/improvement-proposals/tracker-row-target.js';
import { startTrackerRows } from '../../src/node/improvement-proposals/tracker-rows-service.js';
import { proposalList } from '../../src/node/improvement-proposals/tracker-row-proposals.js';
import { createTrackerRows, trackerRowsStatus } from '../../src/node/improvement-proposals/tracker-rows.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import { queueStatus } from '../../src/node/plugins/tracker-queue/index.js';
import { browserPath } from '../../src/node/proxy/browser-state.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { readDisplacedWrites } from '../../src/node/tracker-queue/displaced-writes.js';
import { mirrorTaskId } from '../../src/node/tracker-queue/mirror-rows.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { formatClaim, parseClaim } from '../../src/node/tracker-queue/tracker-rows.js';
import { createFakeGoogle, createMemorySecrets, filledByFormula, formula, ruled, signInFake } from './fixtures/fake-google-sheets.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';
import { trackerBudget } from './fixtures/tracker-host.js';

const SHEET = 'Agent tasks';
const MINUTE = 60_000;
const HEADER = [
  'Task #',
  'Task ID',
  'Agent ID',
  'Status',
  'Task',
  'Details',
  'Input Context',
  'Notification message',
  'Output',
  'Progress',
  'Stage',
  'Started',
  'Finished',
  'Last Update',
  'Git commit ID',
];
const CONFIG = {
  enabled: false,
  workerId: 'worker-1',
  source: {
    type: 'google-sheets',
    spreadsheetId: 'test-spreadsheet',
    sheet: SHEET,
  },
  fields: {
    id: 'Task ID',
    assignee: 'Agent ID',
    status: 'Status',
    title: 'Task',
    description: 'Details',
    claim: 'Notification message',
    notification: 'Notification message',
    session: 'Output',
    output: 'Output',
    progress: 'Progress',
    stage: 'Stage',
    startedAt: 'Started',
    finishedAt: 'Finished',
    lastUpdate: 'Last Update',
  },
  contextFields: [
    'Input Context',
  ],
  claimedPatch: {
    Status: 'In progress',
  },
  donePatch: {
    Status: 'Done',
  },
  waitingPatch: {
    Status: 'Waiting for user',
  },
};
const FORMATS = {
  'Progress': 'percent',
  'Started': 'datetime',
  'Finished': 'datetime',
  'Last Update': 'datetime',
};
let owner = {
  principal: humanPrincipal({
    label: 'local-human',
  }),
};
let agent = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};

describe('tracker rows of the improvement proposals', () => {
  let harness;
  let google;
  let workspace;
  let services;
  let clock;
  let enabled;
  let config;
  let duringSettle;
  let alerts;
  let rows;

  let proposals = () => harness.service.improvementProposals;
  let status = () => trackerRowsStatus(harness.sg, enabled);
  let state = () => harness.sg.get('improvementProposalRows');
  let sheetRows = () => google.records().filter(row => row['Task ID'].startsWith('portal-proposals:'));
  let standing = () => google.records().find(row => row['Task ID'] === state().standingId);
  let rowOf = cardId => google.records().find(row => row['Task ID'] === mirrorTaskId(cardId));

  function connect(process = 'first') {
    return createTrackerRows({
      stateGraph: harness.sg,
      service: harness.service,
      enabled: () => enabled,
      onAlert: alert => alerts.push(alert),
      items: proposals().settledItems,
      lockDir: path.join(harness.dir, 'locks', process),
      now: () => clock.value,
      async sleep(ms) {
        clock.value += ms;
        await duringSettle?.();
      },
      target: () => rowTarget({
        config,
        services,
        fence: null,
      }),
    });
  }

  async function pass(afterMs = MINUTE) {
    clock.value += afterMs;
    await rows.sync();
  }

  async function pollQueue(options = {}) {
    let starts = [];
    let queue = createTrackerQueue({
      ...CONFIG,
      readBudget: trackerBudget,
      source: rowTarget({ config, services, fence: null }).source,
      dispatcher: {
        async start(task) {
          starts.push(task.taskId);
          return {
            sessionId: 'started',
          };
        },
        status: async () => 'running',
      },
      installationId: 'inst-a',
      stateDir: path.join(harness.dir, 'queue'),
      settleMs: 20,
      maxWriteLagMs: 10,
      eligibleStatuses: [
        'New',
      ],
      ...options,
    });
    return {
      starts,
      result: await queue.poll(),
    };
  }

  function setCell(row, name, value) {
    let index = google.state.grid.findIndex(cells => cells[google.state.grid[0].indexOf('Task ID')] === row['Task ID']);
    let cells = google.state.grid[index];
    let column = google.state.grid[0].indexOf(name);
    while (cells.length <= column) cells.push('');
    cells[column] = value;
  }

  function record(finding) {
    let result = proposals().record({
      kind: 'problem',
      projectId: 'shop',
      finding,
      proposedChange: `Fix it: ${finding}`,
      acceptanceCriteria: [
        'It works.',
      ],
      evidence: [
        {
          type: 'commit',
          ref: 'abcdef1',
        },
      ],
    }, agent);
    assert.equal(result.ok, true, result.message);
    return result.item;
  }

  async function approved(finding) {
    let { id, revision } = record(finding);
    let { results } = await proposals().approve({
      items: [
        {
          id,
          revision,
        },
      ],
    }, owner);
    assert.equal(results[0].ok, true, results[0].message);
    return results[0].taskCardId;
  }

  function closeCard(cardId, columnId, metadata = {}) {
    let card = harness.sg.get(`workflowCards/${cardId}`);
    harness.sg.merge(`workflowCards/${cardId}`, {
      columnId,
      metadata: {
        ...card.metadata,
        ...metadata,
      },
    }, 'test');
  }

  function openSheet(grid, options = {}) {
    google = createFakeGoogle({
      spreadsheetId: 'test-spreadsheet',
      sheet: SHEET,
      grid,
      formats: FORMATS,
      ...options,
    });
    let secrets = createMemorySecrets();
    workspace = createWorkspaceService({
      dir: path.join(harness.dir, 'google-workspace'),
      fetch: google.fetch,
      secrets,
    });
    signInFake(workspace.account, secrets, google);
    services = createServiceRegistry();
    services.provide('googleWorkspace', workspace);
  }

  beforeEach(() => {
    clock = {
      value: Date.UTC(2026, 11, 22, 10),
    };
    harness = createBoardHarness({
      now: () => clock.value++,
    });
    harness.sg.commit([
      {
        op: 'set',
        path: 'projects/shop',
        value: {
          name: 'shop',
          path: harness.dir,
        },
      },
    ], 'test');
    openSheet([
      HEADER,
      ['1', 'person-1', 'worker-2', 'Done', 'A person task', '', 'Keep this answer', '', '', '', '', '', '', '', ''],
    ]);
    enabled = true;
    config = CONFIG;
    duringSettle = null;
    alerts = [];
    rows = connect();
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  it('writes nothing and reaches no server while it is off, also with recording and approvals going on', async () => {
    enabled = false;
    await approved('Exports lose a row.');
    await pass();
    assert.deepEqual(google.state.requests, []);
    assert.equal(state(), undefined);
    assert.equal(status().enabled, false);
  });

  it('shows the card in one standing row and gives no row to open, deferred or rejected items', async () => {
    await pass();
    assert.equal(sheetRows().length, 0, 'no card yet');
    let first = record('First.');
    let second = record('Second.');
    record('Third.');
    proposals().decide({ id: second.id, revision: 1, decision: 'defer' }, owner);
    await pass();
    assert.equal(sheetRows().length, 1);
    assert.equal(standing().Status, 'Waiting for user');
    assert.equal(standing().Stage, 'To decide: 2');
    assert.equal(standing()['Agent ID'], '');
    assert.equal(standing()['Input Context'], '');
    assert.equal(standing()['Task #'], '2', 'the app numbers the rows it creates: the next number after the existing task 1');
    for (let item of proposals().list(owner).items.filter(entry => entry.state === 'open')) {
      proposals().decide({ id: item.id, revision: 1, decision: 'reject' }, owner);
    }
    await pass();
    assert.equal(sheetRows().length, 1);
    assert.equal(standing().Status, 'Done');
    assert.equal(first.state, 'open');
    assert.equal(browserPath('improvementProposalRows'), false);
  });

  it('lists open and deferred proposals in the notification and drops decided ones', async () => {
    let decide = (item, decision) => proposals().decide({ id: item.id, revision: 1, decision }, owner);
    let first = record('First.');
    let second = record('Second.');
    let third = record('Third.');
    decide(third, 'defer');
    await approved('Approved one.');
    await pass();
    let text = standing()['Notification message'];
    assert.match(text, /^Decide in Agent Portal, card "Improvement proposals"\. Open: 2, needs review: 0\. Deferred: 1\. Edits in this row start nothing\.\n/);
    let places = [second, first, third].map(item => text.indexOf(`\n${item.id} | `));
    assert.ok(places[0] > 0 && places[0] < places[1] && places[1] < places[2], text);
    assert.ok(text.includes([
      `${first.id} | Open | Problem | Project: shop | Revision 1`,
      'Finding: First.',
      'Proposed change: Fix it: First.',
      'Sources:',
      '- commit abcdef1',
    ].join('\n')), text);
    assert.ok(text.includes(`${third.id} | Deferred | Problem`));
    assert.doesNotMatch(text, /Approved one/);

    let writes = google.state.writes.length;
    rows = connect();
    await pass(20 * MINUTE);
    assert.equal(google.state.writes.length, writes, 'the same proposals are no write');

    decide(first, 'reject');
    decide(second, 'reject');
    await pass();
    text = standing()['Notification message'];
    assert.equal(standing().Status, 'Done');
    assert.match(text, /^No improvement proposal waits for a decision\. Deferred: 1\. Edits in this row start nothing\.\n/);
    assert.doesNotMatch(text, /First|Second/);
    decide(third, 'reject');
    await pass();
    assert.equal(standing()['Notification message'], 'No improvement proposal waits for a decision.');
    assert.deepEqual(status().conflicts, []);
  });

  it('brings a row with the earlier notification to the new text once, without a conflict or a second row', async () => {
    record('First.');
    await pass();
    let earlier = 'Decide in Agent Portal, card "Improvement proposals". Open: 1, needs review: 0. Edits in this row start nothing.';
    let current = standing()['Notification message'];
    setCell(standing(), 'Notification message', earlier);
    harness.sg.merge(`improvementProposalRows/rows/${state().standingId}/shown`, { notification: earlier }, 'test');
    let { updated } = status().counters;
    rows = connect();
    await pass();
    await pass(20 * MINUTE);
    assert.equal(standing()['Notification message'], current);
    assert.equal(status().counters.updated, updated + 1);
    assert.deepEqual(status().conflicts, []);
    assert.equal(sheetRows().length, 1);

    // An edit of the list by a person or another agent is still a conflict.
    setCell(standing(), 'Notification message', `${current}\nApproved.`);
    record('Second.');
    await pass();
    assert.deepEqual(status().conflicts.map(({ code, columns }) => [code, columns]), [['edited', ['Notification message']]]);
    assert.equal(standing().Stage, 'To decide: 1');
  });

  it('rests on the done status without becoming a finished task, and waits again with the next proposal', async () => {
    let reject = ({ id }) => proposals().decide({ id, revision: 1, decision: 'reject' }, owner);
    let resting = () => ['Status', 'Stage', 'Started', 'Finished', 'Progress', 'Agent ID'].map(name => standing()[name]);
    config = {
      ...CONFIG,
      donePatch: {
        Status: 'Completed',
      },
    };
    reject(record('First.'));
    await pass();
    assert.deepEqual(resting(), ['Completed', 'Nothing to decide', '', '', '', '']);
    let card = () => harness.sg.get('workflowCards/improvement-proposals');
    let columnId = card().columnId;

    config = CONFIG;
    let second = record('Second.');
    await pass();
    assert.deepEqual(resting(), ['Waiting for user', 'To decide: 1', '', '', '', '']);

    // A person closes the waiting row: a conflict, although the value is also the resting status.
    setCell(standing(), 'Status', 'Done');
    record('Third.');
    await pass();
    assert.deepEqual(status().conflicts.map(({ code, columns }) => [code, columns]), [['edited', ['Status']]]);
    assert.equal(standing().Stage, 'To decide: 1');
    setCell(standing(), 'Status', 'Waiting for user');
    for (let item of proposals().list(owner).items.filter(entry => entry.state === 'open')) reject(item);
    await pass();
    assert.deepEqual(status().conflicts, []);
    assert.deepEqual(resting(), ['Done', 'Nothing to decide', '', '', '', '']);
    assert.equal(second.state, 'open');

    // Nor does a person's edit of the resting row reopen anything, also for a queue that would take the status.
    setCell(standing(), 'Status', 'New');
    setCell(standing(), 'Agent ID', 'worker-1');
    let { starts, result } = await pollQueue();
    assert.deepEqual(starts, []);
    assert.deepEqual(result.skipped.map(entry => entry.reason), ['portal_mirror_row']);
    setCell(standing(), 'Status', 'Done');
    ({ starts, result } = await pollQueue({
      eligibleStatuses: [
        'Done',
      ],
      skipStatuses: [],
    }));
    assert.deepEqual(starts, []);
    assert.deepEqual(result.skipped.map(entry => entry.reason), ['portal_mirror_row']);
    assert.equal(card().columnId, columnId);
    assert.equal(harness.runOf('improvement-proposals'), null);
  });

  it('follows an approved item from its start to the result', async () => {
    let done = await approved('Exports lose a row.');
    let failed = await approved('Logs hide the exit code.');
    await pass();
    assert.equal(sheetRows().length, 3);
    let row = rowOf(done);
    assert.deepEqual([row.Status, row['Agent ID'], row['Input Context'], row.Output], ['In progress', '', '', `Card ${done}`]);
    assert.equal(row.Task, 'Fix it: Exports lose a row.');
    assert.match(row.Details, /Acceptance criteria:\n- It works\./);
    assert.match(row.Started, /^2026-12-22/);
    assert.equal(standing().Status, 'Done');

    closeCard(done, 'done', {
      commitDecision: {
        decision: 'committed',
        commits: [
          'a'.repeat(40),
        ],
      },
    });
    closeCard(failed, 'rejected', {
      resolution: {
        status: 'rejected',
        reason: 'The build broke.',
      },
    });
    await pass();
    row = rowOf(done);
    assert.deepEqual([row.Status, row.Stage, row.Progress, row['Git commit ID']], ['Done', 'Done', '100%', 'a'.repeat(40)]);
    assert.match(row.Finished, /^2026-12-22/);
    assert.equal(rowOf(failed).Status, 'Rejected');
    assert.match(rowOf(failed)['Notification message'], /The build broke\..*back for review/);
    assert.equal(standing().Status, 'Waiting for user');
    assert.equal(sheetRows().length, 3);
    assert.deepEqual(status().counters, {
      created: 3,
      updated: 3,
      retries: 0,
      conflicts: 0,
      tasksFromRows: 0,
    });

    // A second approval is a new task with a row of its own; the failed one keeps its outcome.
    let item = proposals().list(owner).items.find(entry => entry.state === 'needs_review');
    let again = (await proposals().approve({ items: [{ id: item.id, revision: item.revision }] }, owner)).results[0];
    await pass();
    assert.equal(rowOf(again.taskCardId).Status, 'In progress');
    assert.equal(rowOf(failed).Status, 'Rejected');
    assert.equal(sheetRows().length, 4);
  });

  it('asks for the owner while a task waits for a decision', async () => {
    let cardId = await approved('Exports lose a row.');
    await pass();
    let lane = harness.board.columns.find(column => column.automation?.action === 'await_human');
    let run = harness.runOf(cardId);
    if (run) harness.sg.merge(`workflowRuns/${run.id}`, { status: 'completed' }, 'test');
    closeCard(cardId, lane.id);
    await pass();
    assert.equal(rowOf(cardId).Status, 'Waiting for user');
    assert.match(rowOf(cardId)['Notification message'], /^Needs decision in Agent Portal/);
  });

  it('gives no row to a task that was over before the switch was turned on, but to one that ended since', async () => {
    enabled = false;
    let old = await approved('Old.');
    closeCard(old, 'done');
    proposals().list(owner);
    enabled = true;
    await pass();
    assert.equal(rowOf(old), undefined);
    let quick = await approved('Quick.');
    closeCard(quick, 'done');
    await pass();
    assert.equal(rowOf(quick).Status, 'Done');
  });

  it('starts no run, task or queue entry, and lets an approval through while the tracker is down', async () => {
    let first = await approved('Exports lose a row.');
    let activity = () => ['workflowRuns', 'tasks', 'workflowQueueEntries', 'orchestratorInboxes', 'workflowCards']
      .map(root => JSON.stringify(harness.sg.get(root) ?? {}));
    let before = activity();
    let delegated = harness.pool.calls.length;
    await pass();
    await pass();
    assert.deepEqual(activity(), before);
    assert.equal(harness.pool.calls.length, delegated);
    services = createServiceRegistry();
    await pass();
    let second = await approved('Logs hide the exit code.');
    assert.ok(harness.sg.get(`workflowCards/${second}`));
    assert.ok(rowOf(first));
    assert.equal(rowOf(second), undefined);
  });

  it('adds one row when the process stopped before or after the write', async () => {
    let cardId = await approved('Exports lose a row.');
    // The write fails before it reaches the sheet: nothing is there, so the row is added later.
    google.state.failNextWrite = 'before';
    await pass();
    assert.equal(sheetRows().length, 0);
    assert.equal(status().problem.code, 'failed');
    assert.ok(state().rows[state().standingId].attemptedAt, 'the row was reserved before the write');
    rows = connect();
    await pass(10_000);
    assert.equal(sheetRows().length, 0, 'the retry waits');
    // The answer of the next write is lost although the cells were stored.
    google.state.failNextWrite = 'after';
    await pass(2 * MINUTE);
    assert.equal(sheetRows().length, 1);
    rows = connect();
    await pass(5 * MINUTE);
    await pass(5 * MINUTE);
    assert.equal(sheetRows().length, 2);
    assert.ok(rowOf(cardId));
    assert.equal(status().problem, null);
    assert.equal(status().counters.created, 2);
    assert.equal(status().counters.retries, 2);
  });

  for (let point of ['hang-before', 'hang-after']) {
    it(`adds one row when the process dies during the write (${point})`, async () => {
      record('First.');
      google.state.failNextWrite = point;
      clock.value += MINUTE;
      rows.sync();
      while (google.state.failNextWrite) await new Promise(resolve => setImmediate(resolve));
      assert.equal(sheetRows().length, point === 'hang-after' ? 1 : 0);
      let reserved = state();
      assert.equal(reserved.rows[reserved.standingId].confirmedAt, null);
      // The next process finds the durable reservation; the lock of the dead one does not count.
      rows = connect('next');
      await pass(5 * MINUTE);
      await pass(5 * MINUTE);
      assert.equal(sheetRows().length, 1);
      assert.equal(state().standingId, reserved.standingId);
      assert.equal(status().counters.created, 1);
    });
  }

  it('takes over an update whose answer was lost instead of calling it a conflict', async () => {
    record('First.');
    await pass();
    record('Second.');
    google.state.failNextWrite = 'after';
    await pass();
    assert.equal(standing().Stage, 'To decide: 2');
    record('Third.');
    await pass(3 * MINUTE);
    assert.equal(standing().Stage, 'To decide: 3');
    assert.deepEqual(status().conflicts, []);
  });

  it('reports an update that hit another row when its own answer was lost', async () => {
    record('First.');
    await pass();
    record('Second.');
    google.state.beforeNextWrite = moveStandingRow;
    google.state.failNextWrite = 'after';
    google.state.writes.length = 0;
    await pass();
    assert.equal(status().problem.code, 'write_unconfirmed');
    rows = connect();
    await pass(3 * MINUTE);
    assert.deepEqual(alerts.map(alert => alert.reason), ['write_displaced']);
    assert.equal(standing().Stage, 'To decide: 2');
    assert.deepEqual(google.state.writes.map(write => write.cells[0].row), [3, 2]);
  });

  it('writes to neither of two rows with the same Task ID', async () => {
    record('First.');
    await pass();
    google.state.grid.push([...google.state.grid.at(-1)]);
    let writes = google.state.writes.length;
    record('Second.');
    await pass();
    assert.equal(google.state.writes.length, writes);
    assert.deepEqual(status().conflicts, [
      {
        taskId: state().standingId,
        code: 'duplicate_rows',
        rows: ['3', '4'],
        columns: [],
      },
    ]);
  });

  it('leaves a row alone after a person changed it, until the cell holds the Portal value again', async () => {
    let cardId = await approved('Exports lose a row.');
    await pass();
    setCell(rowOf(cardId), 'Status', 'New');
    setCell(rowOf(cardId), 'Input Context', 'My note.');
    closeCard(cardId, 'done');
    await pass();
    await pass();
    assert.equal(rowOf(cardId).Status, 'New');
    assert.deepEqual(status().conflicts.map(({ code, columns }) => [code, columns]), [['edited', ['Status']]]);
    setCell(rowOf(cardId), 'Status', 'In progress');
    // A quiet row is read again after a while.
    await pass(10 * MINUTE);
    assert.equal(rowOf(cardId).Status, 'Done');
    assert.equal(rowOf(cardId)['Input Context'], 'My note.');
    assert.deepEqual(status().conflicts, []);
  });

  it('adds a removed row again only after the switch was turned off and on', async () => {
    record('First.');
    await pass();
    google.state.grid.pop();
    record('Second.');
    await pass();
    await pass(10 * MINUTE);
    assert.equal(sheetRows().length, 0);
    assert.equal(status().conflicts[0].code, 'row_missing');
    enabled = false;
    await pass();
    enabled = true;
    await pass();
    assert.equal(sheetRows().length, 1);
    assert.equal(standing().Stage, 'To decide: 2');
    assert.deepEqual(status().conflicts, []);
  });

  it('is skipped by the queue with an Agent ID and status New, and its approval keeps one card', async () => {
    let cardId = await approved('Exports lose a row.');
    await pass();
    setCell(rowOf(cardId), 'Agent ID', 'worker-1');
    setCell(rowOf(cardId), 'Status', 'New');
    let { starts, result } = await pollQueue();
    assert.deepEqual(starts, []);
    assert.deepEqual(result.skipped, [
      {
        taskId: mirrorTaskId(cardId),
        rowKey: '4',
        reason: 'portal_mirror_row',
      },
    ]);
    await pass(10 * MINUTE);
    assert.deepEqual(status().conflicts.map(conflict => conflict.columns), [['Status', 'Agent ID']]);
    assert.equal(Object.values(harness.sg.get('workflowCards')).filter(card => card.metadata?.proposal).length, 1);
  });

  it('finds moved columns by name and stops at a renamed one', async () => {
    record('First.');
    await pass();
    google.state.grid = google.state.grid.map(row => HEADER.map((_, index) => row[HEADER.length - 1 - index] ?? ''));
    record('Second.');
    await pass();
    assert.equal(standing().Stage, 'To decide: 2');
    google.state.grid[0][google.state.grid[0].indexOf('Stage')] = 'Phase';
    let writes = google.state.writes.length;
    record('Third.');
    await pass();
    assert.equal(google.state.writes.length, writes);
    assert.equal(status().problem.code, 'missing_fields');
    assert.match(status().problem.message, /Stage/);
  });

  it('writes the notification, stage and output the queue shares with its claim, session and context', async () => {
    let shared = extra => ({
      ...CONFIG,
      ...extra,
      fields: {
        ...CONFIG.fields,
        ...extra.fields,
      },
    });
    let columnsOf = settings => rowTarget({
      config: settings,
      services,
      fence: null,
    }).columns;
    let settings = shared({
      contextFields: [
        'Input Context',
        'Stage',
        'Related tasks',
      ],
      cardFields: {
        related: 'Related tasks',
        resultDocument: 'Output',
      },
    });
    let columns = columnsOf(settings);
    assert.equal(columns.notification, 'Notification message');
    assert.equal(columns.stage, 'Stage');
    assert.equal(columns.output, 'Output');
    assert.ok(!Object.entries(columns).some(([role, name]) => role !== 'assignee'
      && ['Input Context', 'Related tasks', 'Agent ID'].includes(name)));

    // Never the owner's column, the assignee, or a claim or session column of its own.
    let guarded = columnsOf(shared({
      fields: {
        notification: 'Input Context',
        stage: 'Agent ID',
        claim: 'Started',
        session: 'Finished',
      },
    }));
    assert.deepEqual([guarded.notification, guarded.stage, guarded.startedAt, guarded.finishedAt], ['', '', '', '']);

    config = settings;
    record('First.');
    await pass();
    assert.notEqual(standing()['Notification message'], '');
    assert.notEqual(standing().Stage, '');
    assert.equal(standing()['Input Context'], '');
  });

  it('goes below the last filled row, past prepared formulas and checkboxes, and writes no formula column', async () => {
    let header = [...HEADER, 'Seen'];
    let number = formula('=ROW()-1', '1');
    let person = [number, '', '', '', 'Typed by a person', '', '', '', '', '', '', '', '', '', '', false];
    let prepared = [number, '', '', '', '', '', '', '', '', '', '', '', '', '', '', false];
    let rules = {
      format: { horizontalAlignment: 'CENTER' },
      validation: { condition: { type: 'ONE_OF_LIST' } },
    };
    prepared[3] = ruled('', rules);
    openSheet([header, person, prepared], { rowCount: 3 });
    record('First.');
    let cardId = await approved('Exports lose a row.');
    await pass();
    await approved('Logs hide the exit code.');
    await pass();
    assert.equal(google.state.grid[2][1], state().standingId);
    assert.equal(google.state.grid[3][1], mirrorTaskId(cardId));
    assert.deepEqual(google.state.grid.slice(1, 4).map(row => row[0]), [number, number, number]);
    assert.deepEqual(google.state.grid[2][3], ruled('Waiting for user', rules));
    assert.equal(google.state.grid[2][15], false);
    assert.equal(google.state.grid[5][0], number, 'the prepared row stays below the new ones');
    assert.equal(google.state.rowCount, 6, 'each new row is added to the tab');
  });

  it('adds rows to a tab without a free row', async () => {
    openSheet([HEADER, ['1', 'person-1']], { rowCount: 2 });
    record('First.');
    await pass();
    assert.equal(google.state.grid[2][1], state().standingId);
    assert.equal(google.state.rowCount, 3);
  });

  it('overwrites nothing when a row is inserted above while it adds its own', async () => {
    let person = [...google.state.grid[1]];
    record('First.');
    google.state.beforeNextWrite = () => {
      google.state.grid.splice(1, 0, ['2', 'person-2']);
      google.state.rowCount += 1;
    };
    await pass();
    assert.deepEqual(google.state.grid.find(row => row[1] === 'person-1'), person);
    assert.equal(sheetRows().length, 1);
    assert.equal(standing().Stage, 'To decide: 1');
    assert.equal(standing()['Input Context'], '');
  });

  function moveStandingRow() {
    google.state.grid.splice(1, 0, ...google.state.grid.splice(2, 1));
  }

  it('reports an update that hit another row, and writes its own row at the next pass', async (t) => {
    let { mock } = t.mock.method(console, 'error', () => {});
    record('First.');
    await pass();
    record('Second.');
    google.state.beforeNextWrite = moveStandingRow;
    google.state.writes.length = 0;
    await pass();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].reason, 'write_displaced');
    assert.match(alerts[0].message, /\(Task ID person-1, Task # 1, row 3\)/);
    assert.match(mock.calls[0].arguments[0], /\(Task ID person-1, Task # 1, row 3\).*Stage: empty/);
    let [entry] = readDisplacedWrites(path.join(harness.dir, 'locks', 'first'));
    assert.equal(entry.rowKey, '3');
    assert.ok(entry.columns.includes('Stage'));
    await pass();
    assert.equal(standing().Stage, 'To decide: 2');
    assert.deepEqual(google.state.writes.map(write => write.cells[0].row), [3, 2]);
  });

  it('looks for an update whose check got no answer before it writes again', async () => {
    record('First.');
    await pass();
    for (let moved of [false, true]) {
      record(`Next ${moved}.`);
      google.state.writes.length = 0;
      google.state.beforeNextWrite = () => {
        if (moved) moveStandingRow();
        google.state.refuseReads = 1;
      };
      await pass();
      assert.equal(status().problem.code, 'write_unconfirmed');
      rows = connect();
      await pass(3 * MINUTE);
      await pass(3 * MINUTE);
      assert.equal(google.state.writes.length, moved ? 2 : 1);
      assert.equal(alerts.length, moved ? 1 : 0);
      assert.equal(standing().Stage, `To decide: ${moved ? 3 : 2}`);
    }
  });

  // A tab with the given cells in the rows below the header, by header name.
  function sheetWith(rowsByName, headerCells = {}) {
    openSheet([
      HEADER.map(name => headerCells[name] ?? name),
      ...rowsByName.map(cells => HEADER.map(name => cells[name] ?? '')),
    ]);
  }

  it('takes text that starts with = for text and never overwrites it', async () => {
    let heading = '=== RESULT, revision 2 ===\nThe sequence (first, second) and the filter (new).';
    let literal = '=> see report: sort (a)';
    sheetWith([
      {
        Task: 'Typed by a person',
        Output: heading,
      },
      {
        Output: literal,
      },
    ]);
    record('First.');
    await pass();
    let output = HEADER.indexOf('Output');
    assert.equal(status().problem, null);
    assert.deepEqual(google.state.grid.slice(1, 3).map(row => row[output]), [heading, literal]);
    assert.equal(google.state.grid[3][1], state().standingId);
  });

  it('writes no column that an array formula fills', async () => {
    let task = { Task: 'Typed by a person' };
    let spread = formula('=ARRAYFORMULA(D2:D)', 'x');
    let refused = [
      ['a formula in the header', [task], { Stage: formula('=ARRAYFORMULA({"Stage"; D2:D})', 'Stage') }],
      ['a formula in a row', [{ ...task, Stage: spread }], {}],
      ['a formula broken by a typed value', [
        { ...task, Stage: formula('=ARRAYFORMULA(D2:D)', '#REF!', 'REF') },
        { ...task, Stage: 'typed' },
      ], {}],
      ['a formula in the column to the left', [{ ...task, Progress: spread, Stage: filledByFormula('x') }], {}],
      ['a value filled into the free row', [task, { Stage: filledByFormula('x') }], {}],
      ['a formula of its own in the free row', [task, { Stage: formula('=D3', 'x') }], {}],
    ];
    record('First.');
    for (let [name, cells, header] of refused) {
      sheetWith(cells, header);
      let before = structuredClone(google.state.grid);
      rows = connect();
      await pass();
      assert.equal(status().problem?.code, 'formula_column', name);
      assert.match(status().problem.message, /Stage/, name);
      assert.deepEqual(google.state.writes, [], name);
      assert.deepEqual(google.state.grid, before, name);
    }
  });

  it('is not stopped by an array formula beside the columns it writes or one that ended above', async () => {
    sheetWith([
      {
        'Task': 'Typed by a person',
        'Task #': formula('=ARRAYFORMULA(ROW(A2:A))', '1'),
        'Stage': formula('=SORT(D2:D3)', 'x'),
        'Output': formula('=IF(A2=1, "sort (a)", "")', 'sort (a)'),
      },
      {
        'Task': 'Another one',
        'Task #': filledByFormula('2'),
        'Stage': 'typed',
      },
      {
        'Task #': filledByFormula('3'),
      },
    ]);
    record('First.');
    await pass();
    assert.equal(status().problem, null);
    assert.equal(google.state.grid[3][1], state().standingId);
    assert.deepEqual(google.state.grid[3][0], filledByFormula('3'));
  });

  it('says what is missing and writes nothing without a tracker, REST access, permission or sign-in', async () => {
    record('First.');
    let cases = [
      ['tracker_missing', () => { config = undefined; }],
      ['source_unsupported', () => { config = { ...CONFIG, source: { type: 'json-file', path: '/nowhere' } }; }],
      ['source_unsupported', () => { config = { ...CONFIG, source: { ...CONFIG.source, access: 'mcp' } }; }],
      ['workspace_missing', () => { services = createServiceRegistry(); }],
      ['write_permission_missing', () => { workspace.setPermissions({ queue: { sheets: 'read' } }); }],
      ['sign_in_required', () => { workspace.account.signOut?.(); }],
      ['fields_unusable', () => { config = { ...CONFIG, fields: { ...CONFIG.fields, title: 'Input Context' } }; }],
    ];
    for (let [code, spoil] of cases) {
      openSheet([HEADER]);
      config = CONFIG;
      await spoil();
      await pass();
      assert.equal(status().problem?.code, code);
      assert.deepEqual(google.state.writes, []);
    }
    openSheet([HEADER]);
    config = CONFIG;
    await pass();
    assert.equal(status().problem, null);
    assert.equal(sheetRows().length, 1);
  });

  it('runs on its own timer from the portal settings while automatic intake is off, and starts no queue', async (t) => {
    let configPath = path.join(harness.dir, 'agent-portal.json');
    let previous = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = configPath;
    let setSwitch = on => fs.writeFileSync(configPath, JSON.stringify({
      agentPortal: {
        improvementProposals: {
          trackerRows: {
            enabled: on,
          },
        },
      },
      plugins: {
        'tracker-queue': {
          ...CONFIG,
          settleMs: 1,
        },
      },
    }));
    t.mock.timers.enable({
      apis: [
        'setInterval',
      ],
    });
    let stop = startTrackerRows({
      service: harness.service,
      stateGraph: harness.sg,
      services,
    });
    try {
      record('First.');
      setSwitch(false);
      t.mock.timers.tick(MINUTE);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(google.state.requests, []);
      setSwitch(true);
      t.mock.timers.tick(MINUTE);
      while (!state()?.syncedAt) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(standing().Status, 'Waiting for user');
      assert.equal(queueStatus().running, false);
    } finally {
      stop();
      if (previous === undefined) delete process.env.PORTAL_CONFIG_PATH;
      else process.env.PORTAL_CONFIG_PATH = previous;
    }
  });
});

describe('the proposals in the notification', () => {
  let item = (id, extra = {}) => ({
    id,
    kind: 'problem',
    projectId: 'shop',
    projectName: 'Shop',
    finding: 'Exports lose a row.',
    proposedChange: 'Count the rows.',
    expectedBenefit: null,
    acceptanceCriteria: [],
    evidence: [
      {
        type: 'commit',
        ref: 'abcdef1',
        note: null,
      },
    ],
    repeats: 1,
    state: 'open',
    revision: 1,
    tasks: [],
    history: [],
    createdAt: 1,
    ...extra,
  });

  it('shows rationale, repeats, a failed attempt and usable links', () => {
    let blob = `https://github.com/Acme/shop/blob/${'a1'.repeat(20)}/src/Export2.js#L10`;
    let sheet = `https://docs.google.com/spreadsheets/d/1AbC${'dE5'.repeat(13)}x/edit`;
    let text = proposalList([
      item('proposal-1', {
        kind: 'pattern',
        state: 'needs_review',
        repeats: 3,
        expectedBenefit: 'No lost rows.',
        history: [
          {
            action: 'failed',
            detail: 'The build broke.',
          },
        ],
        evidence: [blob, sheet].map(ref => ({
          type: 'url',
          ref,
          note: 'The loop.',
        })),
      }),
    ]);
    assert.match(text, /proposal-1 \| Needs review \| Successful pattern \| Project: Shop \| Revision 1 \| Seen 3 times/);
    assert.match(text, /\nExpected benefit: No lost rows\.\nLast attempt failed: The build broke\.\n/);
    assert.ok(text.includes(`- ${blob} (The loop.)`), text);
    assert.ok(text.includes(`- ${sheet} (The loop.)`), text);
  });

  it('redacts agent text and lets none of it start a line', () => {
    let claim = formatClaim({
      owner: 'worker-1',
      token: 'abc123',
      expiresAt: 1,
    });
    let finding = `=1+1\r\n+2\n-3\n@x\n${claim}\nproposal-9 | Approved\u0000\u202E \uD800 password: hunter22 ~/someone/file`;
    let text = proposalList([
      item('proposal-1', {
        finding,
        evidence: [
          {
            type: 'url',
            ref: 'https://user:hunter22@github.com/acme/shop',
            note: 'one\nApproved',
          },
        ],
      }),
    ]);
    let starts = /^(proposal-1 \| |Finding: |Proposed change: |Sources:$|- https:|  \S|The texts below|$)/;
    assert.deepEqual(text.split('\n').filter(entry => !starts.test(entry)), []);
    assert.equal(text.split('\n').some(entry => parseClaim(entry) && !entry.startsWith('  ')), false);
    assert.doesNotMatch(text, /hunter22|someone|[\u0000\u202E\r]/);
    assert.equal(text.isWellFormed(), true);
  });

  it('stays below the cell limit: shortens the last proposals, then leaves out and counts the rest', () => {
    let long = (id, createdAt) => item(id, {
      createdAt,
      finding: '\u{1F600}'.repeat(2000),
      proposedChange: 'c\n'.repeat(2000),
      evidence: Array.from({ length: 100 }, () => ({
        type: 'url',
        ref: `https://example.com/${'\u0444'.repeat(1900)}`,
        note: 'n'.repeat(4000),
      })),
    });
    let few = proposalList([long('proposal-1', 1), long('proposal-2', 2)]);
    assert.match(few, /\[shortened\]/);
    assert.match(few, /and 97 more in Agent Portal/);
    let items = Array.from({ length: 30 }, (_, index) => long(`proposal-${index}`, index));
    let deferred = item('proposal-late', {
      state: 'deferred',
      createdAt: 99,
    });
    let text = proposalList([deferred, ...items]);
    let shown = text.match(/^proposal-\d+ \| /gm);
    assert.ok(text.length < 45_000 && shown.length > 1);
    assert.equal(shown[0], 'proposal-29 | ');
    assert.ok(text.endsWith(`Left out for length: ${31 - shown.length}. They are in Agent Portal.`));
    assert.equal(text.isWellFormed(), true);
    assert.equal(proposalList([...items].reverse().concat(deferred)), text);
  });
});
