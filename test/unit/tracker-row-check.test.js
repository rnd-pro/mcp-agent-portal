import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRowCheck } from '../../src/node/tracker-queue/row-collisions.js';
import { createTrackerAlert } from '../../src/node/tracker-queue/tracker-alert.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';

const CONFIRMED_MS = 31_000;

function row(rowKey, id, number, title = '', more = {}) {
  return {
    rowKey: String(rowKey),
    fields: {
      'Task ID': id,
      'Task #': number,
      Task: title,
      ...more,
    },
  };
}

describe('row check findings', () => {
  let tmpDir;
  let memoryPath;
  let events;
  let logged;
  let clock;
  let check;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-check-'));
    memoryPath = path.join(tmpDir, 'source.row-memory.json');
    events = [];
    logged = [];
    clock = 0;
    mock.method(console, 'error', text => logged.push(text));
    restart();
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function restart() {
    check = createRowCheck({
      filePath: memoryPath,
      identity: {
        id: 'Task ID',
        number: 'Task #',
      },
      fields: {
        title: 'Task',
        status: 'Status',
        description: 'Details',
      },
      alert: createTrackerAlert(event => events.push(event)),
      now: () => clock,
    });
  }

  function poll(working, archived = []) {
    clock += CONFIRMED_MS;
    check.check({
      tasks: working,
      archive: archived && {
        tasks: archived,
      },
    });
  }

  function pollTwice(working, archived) {
    poll(working, archived);
    poll(working, archived);
  }

  const reasons = () => events.map(event => event.reason);

  it('reports a Task # again once when the rows that hold it change', () => {
    let rows = [
      row(2, 'T-1', '5'),
      row(3, 'T-2', '5'),
    ];
    let third = row(4, 'T-3', '5');
    pollTwice(rows);
    assert.equal(events.length, 1);
    pollTwice([...rows, third]);
    assert.equal(events.length, 2);
    assert.match(events[1].message, /T-3/);
    restart();
    pollTwice([
      row(2, 'T-3', '5'),
      row(3, 'T-1', '5'),
    ], [
      row(9, 'T-2', '5'),
    ]);
    assert.equal(events.length, 2);
    pollTwice(rows);
    assert.equal(reasons().filter(reason => reason === 'row_number_twice').length, 3);
    pollTwice([...rows, row(4, '', '5')]);
    assert.equal(reasons().filter(reason => reason === 'row_number_twice').length, 4);
  });

  it('reports a Task ID again once when a further row takes it', () => {
    let rows = [
      row(2, 'T-1', '1'),
      row(3, 'T-1', '2'),
    ];
    pollTwice(rows);
    pollTwice([...rows, row(4, 'T-1', '3')]);
    pollTwice([row(2, 'T-1', '3'), row(3, 'T-1', '1')], [row(7, 'T-1', '2')]);
    assert.deepEqual(reasons(), [
      'row_id_twice',
      'row_id_twice',
    ]);
  });

  it('does not take a changed set for confirmed by an earlier short change, nor judge it without the history tab', () => {
    let rows = [
      row(2, 'T-1', '5'),
      row(3, 'T-2', '5'),
    ];
    let archived = [row(9, 'T-3', '5')];
    pollTwice(rows, archived);
    pollTwice(rows, null);
    poll(rows, archived);
    poll([...rows, row(4, 'T-4', '5')], archived);
    poll(rows, archived);
    poll([...rows, row(4, 'T-4', '5')], archived);
    assert.equal(events.length, 1);
  });

  it('loads a memory file without row sets silently and reports the next change', () => {
    fs.writeFileSync(memoryPath, JSON.stringify({
      known: {
        'T-1': {
          number: '5',
          rowKey: '2',
          title: 'First',
          status: '',
          description: '',
        },
        'T-2': {
          number: '5',
          rowKey: '3',
          title: 'Second',
          status: '',
          description: '',
        },
        'T-9': {
          number: '9',
          rowKey: '4',
          title: 'Lost',
          status: '',
          description: '',
        },
      },
      gone: {
        'T-9': {
          rowKey: '4',
          candidates: [],
        },
      },
      reported: {
        'number:5': {
          reason: 'row_number_twice',
        },
        'lost:T-9': {
          reason: 'row_task_lost',
        },
      },
    }));
    let rows = [
      row(2, 'T-1', '5', 'First'),
      row(3, 'T-2', '5', 'Second'),
    ];
    pollTwice(rows);
    assert.deepEqual(events, []);
    pollTwice([...rows, row(4, 'T-3', '5', 'Third')]);
    assert.deepEqual(reasons(), ['row_number_twice']);
  });

  it('names a replacement that was added while the lost row still existed', () => {
    let replacement = row(3, 'T-2', '40', 'Replacement');
    poll([row(2, 'T-1', '40', 'Lost'), replacement]);
    pollTwice([replacement]);
    let lost = events.find(event => event.reason === 'row_task_lost');
    assert.match(lost.message, /possible replacement.*T-2.*"Replacement"/i);
    assert.doesNotMatch(lost.message, /No replacement/);
  });

  it('names a known task that was written over the lost row, with the lost Task # or its own', () => {
    let kept = row(2, 'T-1', '1', 'Known');
    let working = [
      kept,
      row(3, 'T-2', '2', 'Lost by number'),
      row(4, 'T-3', '3', 'Lost by row'),
    ];
    poll(working);
    pollTwice([
      kept,
      row(3, 'T-1', '2', 'Known'),
      row(4, 'T-1', '1', 'Known'),
    ]);
    let lost = events.find(event => event.reason === 'row_task_lost').message.split('\n');
    assert.match(lost[0], /T-2.*possible replacement.*T-1, Task # 2,.*row 3/i);
    assert.match(lost[1], /T-3.*T-1, Task # 1,.*row 4/);
    assert.doesNotMatch(lost.join('\n'), /No replacement/);
  });

  it('says that no replacement was seen when no row has the number or the place of the lost one', () => {
    let kept = row(2, 'T-1', '1');
    poll([kept, row(3, 'T-2', '2')]);
    pollTwice([kept]);
    assert.match(events[0].message, /No replacement has been seen so far/);
  });

  it('does not report archived tasks when the history tab is switched off, exchanged or emptied', () => {
    let kept = row(2, 'T-1', '1');
    let lost = row(3, 'T-2', '2');
    let archived = [
      row(2, 'T-7', '7'),
      row(3, 'T-8', '8'),
    ];
    poll([kept, lost], archived);
    pollTwice([kept, lost]);
    pollTwice([kept, lost], [row(2, 'X-1', '900')]);
    assert.deepEqual(events, []);
    pollTwice([kept]);
    assert.deepEqual(reasons(), ['row_task_lost']);
    assert.match(events[0].message, /T-2/);
    assert.doesNotMatch(events[0].message, /T-7|T-8|neither tab/);
  });

  it('reports an archived task whose row was deleted or overwritten while others remain', () => {
    let kept = row(2, 'T-1', '1');
    let archived = [
      row(2, 'T-7', '7'),
      row(3, 'T-8', '8'),
      row(4, 'T-9', '9'),
    ];
    poll([kept], archived);
    pollTwice([kept], [archived[0], row(3, 'T-20', '20', 'Written over'), archived[2]]);
    assert.deepEqual(reasons(), ['row_task_lost']);
    assert.match(events[0].message, /T-8, Task # 8, last on history tab row 3.*no title.*possible replacement.*T-20.*"Written over"/i);
    restart();
    pollTwice([kept], [archived[0], row(3, 'T-20', '20', 'Written over')]);
    assert.equal(events.length, 2);
    assert.match(events[1].message, /^Task ID T-9.*No replacement has been seen so far/);
    pollTwice([kept, row(3, 'T-21', '7')], [row(2, 'T-20', '20', 'Written over')]);
    assert.equal(events.length, 3);
    assert.match(events[2].message, /^Task ID T-7.*possible replacement.*T-21, Task # 7/i);
  });

  it('forgets an archive that cannot be compared, so tasks archived later do not make it look lost', () => {
    let first = row(2, 'T-1', '1');
    let second = row(3, 'T-2', '2');
    poll([first, second], [row(2, 'T-7', '7'), row(3, 'T-8', '8')]);
    pollTwice([first, second], []);
    pollTwice([first], [row(2, 'T-2', '2')]);
    pollTwice([first], [row(2, 'T-7', '7'), row(3, 'T-8', '8')]);
    assert.deepEqual(events, []);
  });

  it('keeps the loss of a large part of the archive to one short alert that names a lost working task first', () => {
    let kept = row(2, 'T-1', '1');
    let archived = Array.from({
      length: 400,
    }, (_, index) => row(index + 2, `H-${index}`, String(index + 100)));
    poll([kept, row(3, 'T-2', '2', 'Working')], archived);
    pollTwice([kept], archived.slice(0, 50));
    assert.equal(events.length, 1);
    assert.match(events[0].message, /^Task ID T-2/);
    assert.match(events[0].message, /and 345 more/);
    assert.ok(events[0].message.length < 1500);
  });

  it('keeps the stored task tab row of a task on both tabs and reports its loss from both', () => {
    let kept = row(2, 'T-1', '1');
    let both = row(3, 'T-2', '2', 'On both tabs', {
      Details: 'Stored text',
    });
    let archived = [
      row(2, 'T-7', '7'),
      row(3, 'T-2', '2'),
    ];
    poll([kept, both], archived);
    pollTwice([kept], [archived[0]]);
    assert.deepEqual(reasons(), ['row_task_lost']);
    assert.match(events[0].message, /T-2, Task # 2, "On both tabs"/);
    assert.match(logged.join(), /Stored text/);
  });

  for (let [name, extra] of [
    ['with archived losses already found', {
      gone: {
        'T-8': {
          candidates: [],
        },
        'T-9': {
          candidates: [],
        },
      },
      reported: {
        'lost:T-8': {
          reason: 'row_task_lost',
        },
      },
    }],
    ['with archived tasks that left unnoticed', {}],
  ]) {
    it(`loads an earlier memory file ${name} silently and reports a later archived loss`, () => {
      fs.writeFileSync(memoryPath, JSON.stringify({
        known: Object.fromEntries(['T-6', 'T-7', 'T-8', 'T-9'].map(id => [id, {
          number: id.slice(2),
        }])),
        gone: {},
        reported: {},
        ...extra,
      }));
      let kept = row(2, 'T-1', '1');
      let archived = [
        row(2, 'T-6', '6'),
        row(3, 'T-7', '7'),
      ];
      pollTwice([kept], archived);
      assert.deepEqual(events, []);
      pollTwice([kept], [archived[0]]);
      assert.deepEqual(reasons(), ['row_task_lost']);
      assert.match(events[0].message, /^Task ID T-7/);
      assert.doesNotMatch(events[0].message, /T-8|T-9/);
    });
  }

  it('limits the title in the alert, the log and the memory file', () => {
    let title = 'long title '.repeat(100);
    let kept = row(2, 'T-1', '5', title);
    poll([kept, row(3, 'T-2', '5', title)]);
    pollTwice([kept]);
    pollTwice([kept, row(3, 'T-3', '5', title)]);
    assert.deepEqual(reasons(), [
      'row_task_lost',
      'row_number_twice',
    ]);
    assert.equal(logged.length, 2);
    for (let text of [...events.map(event => event.message), ...logged, fs.readFileSync(memoryPath, 'utf8')]) {
      assert.match(text, /long title/);
      assert.doesNotMatch(text, /(long title ){15}/);
    }
  });

  it('keeps an alert about many rows well below the message limit and counts the rest', () => {
    let title = 'x'.repeat(300);
    let rows = Array.from({
      length: 60,
    }, (_, index) => row(index + 3, `T-${index}`, String(index + 100), title));
    let kept = row(2, 'T-kept', '1');
    poll([kept, ...rows]);
    pollTwice([kept]);
    assert.equal(events.length, 1);
    assert.ok(events[0].message.length < 3500);
    let named = events[0].message.match(/^Task ID /gm).length;
    assert.match(events[0].message, new RegExp(`and ${60 - named} more`));
    pollTwice([kept, ...rows.map(item => row(item.rowKey, item.fields['Task ID'], '7', title))]);
    assert.equal(events.length, 2);
    assert.ok(events[1].message.length < 3500);
    assert.match(events[1].message, /on 60 rows.*and 55 more/);
  });

  it('does not take a placeholder for a task number', () => {
    let rows = ['-', '#REF!', '#DIV/0!', '#N/A', '?'].flatMap((number, index) => [
      row(index * 2 + 2, `A-${index}`, number),
      row(index * 2 + 3, `B-${index}`, number),
    ]);
    pollTwice([...rows, row(20, 'T-1', '#12'), row(21, 'T-2', '12')]);
    assert.deepEqual(reasons(), ['row_number_twice']);
    assert.match(events[0].message, /Task # 12 /);
  });

  it('runs in the poll of the queue', async () => {
    let queue = createTrackerQueue({
      readBudget: trackerBudget,
      source: {
        id: 'memory:row-check',
        listRows: async () => [
          row(2, 'T-1', '5'),
          row(3, 'T-2', '5'),
        ],
        async updateRow() {
          assert.fail('the row check must not write');
        },
      },
      dispatcher: {},
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: tmpDir,
      now: () => clock,
      onAlert: event => events.push(event),
    });
    await queue.poll();
    clock += CONFIRMED_MS;
    await queue.poll();
    assert.deepEqual(reasons(), ['row_number_twice']);
  });
});
