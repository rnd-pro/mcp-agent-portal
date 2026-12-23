import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { taskArtifacts } from '../../src/node/artifacts/artifact-index.js';
import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';
import { artifactText } from '../../src/node/tracker-queue/artifact-column.js';
import '../../src/node/tracker-queue/google-sheets-source.js';
import { createTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { fencedDispatcher, fencedSource } from '../../src/node/tracker-queue/tracker-continuity.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { createFakeGoogle, createInstallationClock, createMemorySecrets, signInFake } from './fixtures/fake-google-sheets.js';
import { trackerBudget } from './fixtures/tracker-host.js';

const SPREADSHEET_ID = 'test-spreadsheet';
const SHEET = 'Agent tasks';
const HEADER = [
  'Task ID',
  'Agent ID',
  'Status',
  'Task',
  'Claim',
  'Session',
  'Started',
  'Finished',
  'Notification',
  'Artifacts',
];
const FIELDS = {
  id: 'Task ID',
  assignee: 'Agent ID',
  status: 'Status',
  title: 'Task',
  claim: 'Claim',
  session: 'Session',
  startedAt: 'Started',
  finishedAt: 'Finished',
  notification: 'Notification',
};
const DOCUMENT_ID = '1ExampleDocument';

function row(id, artifacts = '', status = 'Done') {
  return [id, 'worker-1', status, `Task ${id}`, '', '', '', '', '', artifacts];
}

function preview(name, at = 1, link = `https://previews.example.com/p/${name}/`) {
  return {
    kind: 'preview',
    label: name,
    role: null,
    link,
    at,
  };
}

function textOf(...names) {
  return names.map(name => `${name} (preview): https://previews.example.com/p/${name}/`).join('\n');
}

describe('text of the artifacts column', () => {
  it('lists only results a reader of the table can open, in a stable order', () => {
    let documentLink = `https://docs.google.com/document/d/${DOCUMENT_ID}/edit`;
    let entries = [
      preview('second', 2),
      preview('first', 1),
      preview('local', 3, 'https://127.0.0.1:8080/p/'),
      preview('intranet', 3, 'https://preview.internal/p/'),
      preview('plain', 3, 'http://previews.example.com/p/'),
      preview('login', 3, 'https://user:pass@previews.example.com/p/'),
      preview('secret', 3, `https://previews.example.com/p/?key=ghp_${'a1B2'.repeat(9)}`),
      {
        ...preview('file', 3),
        kind: 'file',
      },
      {
        kind: 'tracker',
        label: '#7',
        link: 'https://docs.google.com/spreadsheets/d/x/edit',
      },
      {
        kind: 'document',
        label: null,
        role: 'result',
        link: documentLink,
        at: 4,
      },
    ];

    assert.equal(artifactText(entries), textOf('first', 'second'));
    assert.equal(artifactText(entries.toReversed()), textOf('first', 'second'));
    assert.equal(artifactText(entries, [DOCUMENT_ID]), `${textOf('first', 'second')}\nResult document: ${documentLink}`);
  });

  it('counts the results after the eighth line', () => {
    let lines = artifactText(Array.from({
      length: 10,
    }, (_, index) => preview(`p${index}`, index))).split('\n');

    assert.equal(lines.length, 9);
    assert.equal(lines[8], '2 more in Agent Portal');
  });

  it('takes the previews of the card and of the cards split from it', () => {
    let card = (id, fields = {}) => ({
      id,
      ...fields,
      metadata: {
        ...fields.metadata,
        publication: {
          preview: {
            link: `https://previews.example.com/p/${id}/`,
            slug: id,
            publishedAt: 1,
            state: 'published',
          },
        },
      },
    });
    let cards = {
      root: card('root'),
      child: card('child', {
        parentCardId: 'root',
      }),
      other: card('other'),
    };
    let stateGraph = {
      get: name => (name === 'workflowCards' ? cards : undefined),
    };

    assert.equal(artifactText(taskArtifacts(stateGraph, 'root')), textOf('child', 'root'));
  });
});

for (let access of [
  'rest',
  'mcp',
]) describe(`artifacts column over ${access}`, () => {
  let tmpDir;
  let google;
  let source;
  let alerts;
  let results;
  let starts;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-artifacts-'));
    alerts = [];
    results = {};
    starts = [];
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function setup(rows, history = [], { header = HEADER, historyHeader = HEADER } = {}) {
    let cut = (cells, names) => cells.slice(0, names.length);
    google = createFakeGoogle({
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      grid: [header, ...rows.map(cells => cut(cells, header))],
      history: [historyHeader, ...history.map(cells => cut(cells, historyHeader))],
    });
    let secrets = createMemorySecrets();
    let workspace = createWorkspaceService({
      dir: path.join(tmpDir, 'google-workspace'),
      fetch: google.fetch,
      secrets,
    });
    signInFake(workspace.account, secrets, google);
    let services = createServiceRegistry();
    services.provide('googleWorkspace', workspace);
    source = createTaskSource({
      type: 'google-sheets',
      spreadsheetId: SPREADSHEET_ID,
      sheet: SHEET,
      historySheet: 'History',
      access,
    }, {
      services,
    });
  }

  function queueWith(options = {}) {
    return createTrackerQueue({
      readBudget: trackerBudget,
      source,
      dispatcher: {
        async start(task) {
          starts.push(task.taskId);
          return {
            sessionId: `session-${task.taskId}`,
          };
        },
        async status() {
          return 'running';
        },
        artifacts: task => results[task.taskId] ?? null,
      },
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: path.join(tmpDir, 'state'),
      fields: FIELDS,
      eligibleStatuses: ['New'],
      settleMs: 60,
      maxWriteLagMs: 30,
      artifacts: {
        column: 'Artifacts',
      },
      onAlert: alert => alerts.push(alert),
      ...createInstallationClock(),
      ...options,
    });
  }

  let cell = (grid, line) => grid[line - 1][HEADER.indexOf('Artifacts')] ?? '';
  let reasons = () => alerts.map(alert => alert.reason);

  it('writes nothing without the setting', async () => {
    setup([row('T-1')], [row('T-2')]);
    results = {
      'T-1': [preview('one')],
      'T-2': [preview('two')],
    };

    await queueWith({
      artifacts: undefined,
    }).poll();

    assert.deepEqual(google.state.writes, []);
  });

  it('fills both tabs once and follows a change', async () => {
    setup([row('T-1'), row('T-3')], [row('T-2')]);
    results = {
      'T-1': [preview('one')],
      'T-2': [preview('two')],
    };
    let queue = queueWith();

    await queue.poll();
    await queue.poll();

    assert.equal(cell(google.state.grid, 2), textOf('one'));
    assert.equal(cell(google.state.grid, 3), '');
    assert.equal(cell(google.state.history, 2), textOf('two'));
    assert.equal(google.state.writes.length, 2);
    assert.ok(google.state.writes.every(({ cells, literal }) => literal && cells.length === 1));

    results['T-2'] = [preview('two'), preview('three', 2)];
    results['T-1'] = [];
    await queueWith().poll();

    assert.equal(cell(google.state.history, 2), textOf('two', 'three'));
    assert.equal(cell(google.state.grid, 2), '');
    assert.deepEqual(alerts, []);
  });

  it('leaves the text of a person and a cell they emptied', async () => {
    setup([row('T-1', 'my own link'), row('T-2')], [row('T-3', 'kept by hand')]);
    results = {
      'T-1': [preview('one')],
      'T-2': [preview('two')],
      'T-3': [preview('three')],
    };
    let queue = queueWith();
    await queue.poll();
    assert.equal(cell(google.state.grid, 3), textOf('two'));

    google.state.grid[2][HEADER.indexOf('Artifacts')] = '';
    results['T-2'] = [preview('two'), preview('new', 2)];
    await queue.poll();

    assert.equal(cell(google.state.grid, 2), 'my own link');
    assert.equal(cell(google.state.grid, 3), '');
    assert.equal(cell(google.state.history, 2), 'kept by hand');
    assert.equal(google.state.writes.length, 1);
  });

  it('claims as before when a tab lacks the column, and still fills the other tab', async () => {
    setup([row('T-1', '', 'New')], [row('T-2')], {
      header: HEADER.slice(0, -1),
    });
    results = {
      'T-1': [preview('one')],
      'T-2': [preview('two')],
    };
    let queue = queueWith();

    await queue.poll();
    await queue.poll();

    assert.deepEqual(starts, ['T-1']);
    assert.equal(cell(google.state.history, 2), textOf('two'));
    assert.deepEqual(reasons(), ['artifacts_column_missing']);
    assert.match(alerts[0].message, /task tab/);
  });

  it('stays off, and claims go on, when the column has another use', async () => {
    setup([row('T-1', '', 'New')]);
    results = {
      'T-1': [preview('one')],
    };

    await queueWith({
      artifacts: {
        column: 'Notification',
      },
    }).poll();

    assert.deepEqual(starts, ['T-1']);
    assert.deepEqual(reasons(), ['artifacts_column_taken']);
    assert.equal(google.state.grid[1][HEADER.indexOf('Notification')], '');
  });

  it('skips a task that has two rows', async () => {
    setup([row('T-1')], [row('T-1')]);
    results = {
      'T-1': [preview('one')],
    };

    await queueWith().poll();

    assert.deepEqual(google.state.writes, []);
  });

  it('writes at most five cells per poll', async () => {
    let ids = Array.from({
      length: 7,
    }, (_, index) => `T-${index}`);
    setup([], ids.map(id => row(id)));
    results = Object.fromEntries(ids.map(id => [id, [preview(id)]]));
    let queue = queueWith();

    await queue.poll();
    assert.equal(google.state.writes.length, 5);
    await queue.poll();
    assert.equal(google.state.writes.length, 7);
  });

  it('knows its own text after a write without an answer and a restart', async () => {
    setup([], [row('T-1')]);
    results = {
      'T-1': [preview('one')],
    };
    google.state.failNextWrite = 'after';
    await queueWith().poll();
    assert.equal(cell(google.state.history, 2), textOf('one'));

    results['T-1'] = [preview('two')];
    await queueWith().poll();

    assert.equal(cell(google.state.history, 2), textOf('two'));
  });

  it('reports a write that hit a moved row and writes its own row at the next poll', async () => {
    setup([], [row('T-1'), row('T-2')]);
    results = {
      'T-1': [preview('one')],
    };
    google.state.beforeNextWrite = () => google.state.history.splice(1, 0, row('T-9', 'text of another row'));
    let queue = queueWith();

    await queue.poll();
    assert.deepEqual(reasons(), ['write_displaced']);
    assert.match(alerts[0].message, /^On the history tab: /);
    await queue.poll();

    assert.equal(cell(google.state.history, 3), textOf('one'));
    assert.equal(cell(google.state.history, 4), '');
  });

  it('passes the fence of a running portal, and writes nothing once it is fenced', async () => {
    setup([], [row('T-1')]);
    let current = true;
    let fence = {
      assertCurrent() {
        if (!current) throw Object.assign(new Error('fenced'), {
          code: 'generation_fenced',
        });
      },
    };
    let fenced = fencedSource(source, fence);
    let dispatcher = fencedDispatcher({
      start: async () => ({}),
      status: async () => 'running',
      artifacts: () => [preview('one')],
    }, fence);
    await queueWith({
      source: fenced,
      dispatcher,
    }).poll();
    assert.equal(cell(google.state.history, 2), textOf('one'));

    current = false;
    await assert.rejects(fenced.updateHistoryRow('2', {
      Artifacts: 'late',
    }), {
      code: 'generation_fenced',
    });
  });
});
