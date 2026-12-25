import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createGoogleSheetsTaskSource } from '../../src/node/tracker-queue/google-sheets-source.js';
import { createRestSheetsTransport } from '../../src/node/tracker-queue/google-sheets-transports.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { createFakeGoogle, filledByFormula, formula } from './fixtures/fake-google-sheets.js';
import { trackerBudget } from './fixtures/tracker-host.js';

const SHEET = 'Agent tasks';
const HEADER = [
  'Task #', 'Task ID', 'Agent ID', 'Status', 'Task', 'Details', 'Input Context', 'Claim', 'Started', 'Finished',
  'Progress', 'Stage', 'Notification', 'Priority', 'Extra',
];
const FIELDS = {
  id: 'Task ID',
  assignee: 'Agent ID',
  status: 'Status',
  title: 'Task',
  description: 'Details',
  claim: 'Claim',
  session: '',
  startedAt: 'Started',
  finishedAt: 'Finished',
  progress: 'Progress',
  stage: 'Stage',
  notification: 'Notification',
};
const REVIEW = 'Work finished; waits for the owner\'s review.';
const HINT = 'New input was seen after this work finished. If it asks for more work, set the status to "New"; otherwise nothing is needed.';
const COALESCE_MS = 60_000;

describe('owner input around the end of a tracker task', () => {
  let dir;
  let google;
  let clock;
  let run;
  let starts;
  let events;
  let alerts;
  let logError;
  let refusedText;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-late-input-'));
    clock = Date.UTC(2026, 6, 1);
    run = {
      state: 'running',
    };
    starts = [];
    events = [];
    alerts = [];
    refusedText = null;
    logError = console.error;
    console.error = () => {};
    google = createFakeGoogle({
      spreadsheetId: 'test-spreadsheet',
      sheet: SHEET,
      grid: [
        HEADER,
        HEADER.map(name => ({
          'Task #': '7',
          'Task ID': 'T-7',
          'Agent ID': 'w1',
          'Status': 'New',
          'Task': 'Paint the fence',
          'Details': 'Two coats.',
          'Input Context': 'Use green.',
        })[name] ?? ''),
      ],
      history: [HEADER],
      formats: {
        Progress: 'percent',
        Started: 'datetime',
        Finished: 'datetime',
      },
    });
    google.state.accessTokens.add('token');
  });

  afterEach(() => {
    console.error = logError;
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  function createQueue({ archiveBy, fields = {}, fetch = refusingFullCells, ...options } = {}) {
    let source = createGoogleSheetsTaskSource({
      spreadsheetId: 'test-spreadsheet',
      sheet: SHEET,
      ...(archiveBy ? { archiveBy } : {}),
    }, {
      transport: createRestSheetsTransport({
        spreadsheetId: 'test-spreadsheet',
        getAccessToken: async () => 'token',
        fetch,
      }),
    });
    return createTrackerQueue({
      source,
      readBudget: trackerBudget,
      dispatcher: {
        async start(task) {
          starts.push(task.revision);
          run.atStart?.(task);
          return {
            sessionId: `card-${task.taskId}`,
          };
        },
        async status(sessionId) {
          await run.meanwhile?.();
          return {
            state: run[sessionId] ?? run.state,
          };
        },
        async applyEvent(sessionId, task, event) {
          events.push(`${event.kind}:${event.revision}`);
          return {
            note: `Revision ${event.revision} received.`,
          };
        },
      },
      workerId: 'w1',
      installationId: 'inst-1',
      stateDir: path.join(dir, 'queue'),
      fields: {
        ...FIELDS,
        ...fields,
      },
      contextFields: ['Input Context'],
      claimedPatch: {
        Status: 'In progress',
      },
      donePatch: {
        Status: 'Ready for Review',
      },
      failedPatch: {
        Status: 'Blocked',
      },
      coalesceMs: COALESCE_MS,
      now: () => clock,
      sleep: async ms => {
        clock += ms;
      },
      onAlert: alert => alerts.push(alert.reason),
      ...options,
    });
  }

  let cell = name => google.records().find(record => record['Task ID'] === 'T-7')[name];

  function edit(patch) {
    for (let [name, value] of Object.entries(patch)) google.state.grid.find(row => row[1] === 'T-7')[HEADER.indexOf(name)] = value;
  }

  function journalFile() {
    return path.join(dir, 'queue', fs.readdirSync(path.join(dir, 'queue')).find(name => /^[0-9a-f]+\.json$/.test(name)));
  }

  let entry = () => JSON.parse(fs.readFileSync(journalFile(), 'utf8')).tasks['T-7'];

  async function finished(options, state = 'done') {
    let queue = createQueue(options);
    await queue.poll();
    run.state = state;
    await queue.poll();
    assert.equal(entry().state, state);
    return queue;
  }

  async function writesOf(action) {
    let before = google.state.writes.length;
    await action();
    return google.state.writes.length - before;
  }

  // A cell with the text `refusedText` is too long for another line.
  async function refusingFullCells(url, init = {}) {
    if (refusedText && String(init.body ?? '').includes(refusedText)) {
      return new Response('{"error":{"message":"The cell is full."}}', {
        status: 400,
      });
    }
    return google.fetch(url, init);
  }

  function addRows(count) {
    for (let index = 0; index < count; index++) {
      let row = [...google.state.grid[1]];
      row[HEADER.indexOf('Task #')] = `${index + 20}`;
      row[HEADER.indexOf('Task ID')] = `L-${index}`;
      google.state.grid.push(row);
    }
  }

  async function pollOften(queue) {
    for (let count = 0; count < 8; count++) {
      await queue.poll();
      clock += COALESCE_MS;
    }
  }

  // Answers 429 to the read that checks the next write once `armed` is set.
  function refusingTheCheck() {
    let written = false;
    let refused = {
      armed: false,
      async fetch(url, init = {}) {
        let reads = (init.method ?? 'GET') === 'GET';
        if (reads && written) {
          written = false;
          refused.armed = false;
          return new Response('{"error":{"message":"Quota exceeded"}}', {
            status: 429,
          });
        }
        let response = await google.fetch(url, init);
        written = refused.armed && !reads;
        return response;
      },
    };
    return refused;
  }

  describe('at the finish', () => {
    it('keeps a task open while an edit settles, then works on it as the next revision', async () => {
      let queue = createQueue();
      await queue.poll();
      edit({ 'Input Context': 'Use green. Leave the gate.' });
      run.state = 'done';
      let early = await queue.poll();
      assert.deepEqual(early.finished, []);
      assert.equal(cell('Status'), 'In progress');

      run.state = 'running';
      clock += COALESCE_MS;
      await queue.poll();
      assert.deepEqual(events, ['requirement_change:2']);
      assert.equal(entry().state, 'running');

      run.state = 'done';
      await queue.poll();
      await queue.poll();
      assert.equal(entry().revision, 2);
      assert.equal(cell('Notification'), REVIEW);
    });

    it('does not finish a task whose input changed between the read of the poll and the finish write', async () => {
      let queue = createQueue();
      await queue.poll();
      run = {
        state: 'done',
        meanwhile: () => edit({ 'Input Context': 'Use blue.' }),
      };
      let raced = await queue.poll();
      assert.deepEqual(raced.finished, []);
      assert.deepEqual(raced.skipped.map(item => item.reason), ['row_changed']);
      assert.equal(cell('Status'), 'In progress');
      assert.equal(cell('Finished'), '');

      run = {
        state: 'done',
      };
      await queue.poll();
      clock += COALESCE_MS;
      await queue.poll();
      assert.deepEqual(events, ['requirement_change:2']);
      assert.deepEqual(starts, [1]);
    });

    it('shows the hint when the edit came after the last check of the finish write', async () => {
      let queue = createQueue();
      await queue.poll();
      run = {
        state: 'done',
        meanwhile: () => {
          google.state.beforeNextWrite = () => edit({ 'Input Context': 'Use blue.' });
        },
      };
      await queue.poll();
      assert.equal(entry().state, 'done');
      run = {
        state: 'done',
      };
      await queue.poll();
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT}`);
      assert.equal(cell('Status'), 'Ready for Review');
    });
  });

  describe('after the finish', () => {
    it('adds one hint below the review text, starts nothing and writes nothing on an unchanged row', async () => {
      let queue = await finished();
      assert.equal(await writesOf(() => queue.poll()), 0);
      edit({ 'Input Context': 'Use green. Also the gate.' });
      assert.equal(await writesOf(() => queue.poll()), 1);
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT}`);
      assert.equal(cell('Status'), 'Ready for Review');
      assert.equal(cell('Stage'), 'Waiting for owner review');
      assert.equal(await writesOf(async () => {
        await queue.poll();
        await createQueue().poll();
        edit({ 'Input Context': 'Use green. Also the gate and the bench.' });
        await queue.poll();
        await queue.poll();
      }), 0, 'the hint already stands on the row');
      assert.deepEqual(starts, [1]);
      assert.deepEqual(events, []);
    });

    it('takes the hint back when the owner takes the edit back', async () => {
      let queue = await finished();
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      edit({ 'Input Context': 'Use green.' });
      assert.equal(await writesOf(() => queue.poll()), 1);
      assert.equal(cell('Notification'), REVIEW);
      assert.equal(await writesOf(() => queue.poll()), 0);
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT}`);
    });

    it('keeps the text of the owner, and shows a removed hint again only for a new edit', async () => {
      let queue = await finished();
      edit({
        'Notification': 'Ask Sam first.\n\nThen paint.',
        'Input Context': 'Use blue.',
      });
      await queue.poll();
      assert.equal(cell('Notification'), `Ask Sam first.\n\nThen paint.\n${HINT}`);
      edit({ Notification: 'Sam agreed.' });
      assert.equal(await writesOf(() => queue.poll()), 0);
      edit({ 'Input Context': 'Use red.' });
      await queue.poll();
      edit({ Notification: `Sam agreed.\n${HINT}\nPaint on Monday.`, Status: 'Paused' });
      await queue.poll();
      assert.equal(cell('Notification'), 'Sam agreed.\nPaint on Monday.');
    });

    it('drops the hint when the owner sets New and the work continues with the new input', async () => {
      let queue = await finished();
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      edit({ Status: 'New' });
      run.state = 'running';
      await queue.poll();
      assert.deepEqual(starts, [1, 2]);
      assert.equal(entry().lateInput, undefined);
      await queue.poll();
      assert.equal(cell('Notification'), '');
      run.state = 'done';
      await queue.poll();
      assert.equal(await writesOf(() => queue.poll()), 0);
      assert.equal(cell('Notification'), REVIEW);
    });

    for (let [status, text] of [['Done', 'Done by w1@inst-1: card-T-7'], ['Rejected', 'Cancelled by the owner.']]) {
      it(`replaces the hint in one write when the owner sets ${status}`, async () => {
        let queue = await finished();
        edit({ 'Input Context': 'Use blue.' });
        await queue.poll();
        edit({ Status: status });
        assert.equal(await writesOf(() => queue.poll()), 1);
        assert.equal(cell('Notification'), text);
        assert.equal(entry().lateInput, undefined);
        assert.equal(await writesOf(() => queue.poll()), 0);
      });
    }

    it('moves an accepted row to the history tab without the hint, also when its removal had to wait', async () => {
      let queue = await finished({ archiveBy: 'inst-1' });
      edit({
        'Notification': 'My own note.',
        'Input Context': 'Use blue.',
      });
      await queue.poll();
      edit({ Status: 'Done' });
      await queue.poll();
      assert.equal(cell('Notification'), 'My own note.');
      edit({ Notification: `My own note.\n${HINT}` });
      let stored = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
      stored.tasks['T-7'].lateInput = 'not removed yet';
      fs.writeFileSync(journalFile(), JSON.stringify(stored));
      for (let count = 0; count < 5; count++) {
        google.state.failNextWrite = {
          status: 400,
          stored: false,
        };
        await queue.poll();
        clock += COALESCE_MS;
      }
      assert.equal(google.state.history.length, 1, 'the row waits for the removal');

      google.state.failNextWrite = null;
      for (let count = 0; count < 5; count++) {
        await queue.poll();
        clock += COALESCE_MS;
      }
      let [, archived] = google.state.history;
      assert.equal(archived?.[HEADER.indexOf('Notification')], 'My own note.');
    });

    for (let status of ['Done', 'Rejected', 'Paused', 'Draft']) {
      it(`shows no hint on a row with status ${status}`, async () => {
        let queue = await finished();
        edit({
          'Input Context': 'Use blue.',
          'Status': status,
        });
        await queue.poll();
        assert.ok(!cell('Notification').includes(HINT));
        assert.equal(await writesOf(() => queue.poll()), 0);
      });
    }

    it('removes the hint while the row is paused and shows it again when it returns to review', async () => {
      let queue = await finished();
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      edit({ Status: 'Draft' });
      await queue.poll();
      assert.equal(cell('Notification'), REVIEW);
      edit({ Status: 'Ready for Review' });
      await queue.poll();
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT}`);
    });

    it('writes nothing on a row that belongs to another agent now', async () => {
      let queue = await finished();
      edit({
        'Input Context': 'Use blue.',
        'Agent ID': 'w2',
      });
      assert.equal(await writesOf(() => queue.poll()), 0);
    });

    it('shows the hint on a failed task too', async () => {
      let queue = await finished({}, 'failed');
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      assert.equal(cell('Notification'), `Failed: run failed\n${HINT}`);
      assert.equal(cell('Status'), 'Blocked');
    });

    it('tries again after another edit stopped the write', async () => {
      let queue = await finished();
      edit({ 'Input Context': 'Use blue.' });
      let reads = 0;
      google.state.onRequest = ({ method }) => {
        reads += method === 'GET' ? 1 : 0;
        if (reads === 2) edit({ Notification: 'A note.' });
      };
      assert.equal(await writesOf(() => queue.poll()), 0);
      google.state.onRequest = null;
      await queue.poll();
      assert.equal(cell('Notification'), `A note.\n${HINT}`);
    });

    it('uses the notification column that the claim shares, and a start status of the configuration', async () => {
      let shared = {
        fields: {
          claim: 'Notification',
        },
        eligibleStatuses: ['Go', 'Go on'],
      };
      edit({ Status: 'Go' });
      let queue = await finished(shared);
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT.replace('New"', 'Go"')}`);
      edit({ Status: 'Go' });
      run.state = 'running';
      await queue.poll();
      assert.match(cell('Notification'), /^w1@inst-1 #\w+ until \S+$/);
    });

    it('says nothing about a task finished by a build that recorded no input values', async () => {
      let queue = await finished();
      let stored = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
      delete stored.tasks['T-7'].inputValues;
      fs.writeFileSync(journalFile(), JSON.stringify(stored));
      edit({ 'Input Context': 'Use blue.' });
      assert.equal(await writesOf(() => queue.poll()), 0);
    });

    it('shows no hint on a row with a start status that is not claimed', async () => {
      let held = false;
      let queue = await finished({ claimsHeld: () => held });
      held = true;
      edit({
        'Input Context': 'Use blue.',
        'Status': 'New',
      });
      assert.equal(await writesOf(() => queue.poll()), 0);
      assert.equal(cell('Notification'), REVIEW);
    });

    it('leaves a row alone while an earlier write to it has no answer', async () => {
      let queue = await finished();
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      edit({ Status: 'Done' });
      google.state.failNextWrite = 'before';
      assert.equal(await writesOf(() => queue.poll()), 0);
      await queue.poll();
      assert.equal(cell('Notification'), 'Done by w1@inst-1: card-T-7');
    });

    it('does not take an input field that an update added for an edit', async () => {
      await finished();
      let updated = createQueue({ contextFields: ['Input Context', 'Extra'] });
      edit({ Extra: 'A text that was there before the update.' });
      assert.equal(await writesOf(() => updated.poll()), 0);
      edit({ 'Input Context': 'Use blue.' });
      await updated.poll();
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT}`);
    });

    it('shows no hint for a new priority, and does not repeat a removed hint for one', async () => {
      let queue = await finished({ cardFields: { priority: 'Priority' } });
      edit({ Priority: 'high' });
      assert.equal(await writesOf(() => queue.poll()), 0);
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT}`);
      edit({
        Notification: 'Read.',
        Priority: 'low',
      });
      assert.equal(await writesOf(() => queue.poll()), 0);
    });

    let foreignCells = {
      'formula': formula('=HYPERLINK("https://example.com", "Plan")', 'Plan'),
      'text filled by a formula elsewhere': filledByFormula('Plan'),
      'number': 42,
    };
    for (let [what, value] of Object.entries(foreignCells)) {
      it(`leaves a ${what} in the notification cell as it is, and looks at it once`, async () => {
        let queue = await finished();
        edit({
          'Notification': value,
          'Input Context': 'Use blue.',
        });
        assert.equal(await writesOf(() => queue.poll()), 0);
        assert.deepEqual(google.state.grid[1][HEADER.indexOf('Notification')], value);
        let requests = 0;
        google.state.onRequest = ({ url }) => {
          requests += String(url).includes('userEnteredValue') ? 1 : 0;
        };
        await queue.poll();
        assert.equal(requests, 0);
      });
    }

    it('handles running tasks first and shows a few hints per poll', async () => {
      addRows(7);
      let queue = createQueue();
      for (let count = 0; count < 4; count++) await queue.poll();
      run = {
        'state': 'done',
        'card-T-7': 'running',
      };
      for (let count = 0; count < 4; count++) await queue.poll();
      for (let row of google.state.grid.slice(2)) row[HEADER.indexOf('Input Context')] = 'Use blue.';
      let hinted = () => google.records().filter(record => String(record.Notification).includes(HINT)).length;
      let hintedAtRun = [];
      run.meanwhile = () => hintedAtRun.push(hinted());
      await queue.poll();
      assert.deepEqual(hintedAtRun, [0]);
      assert.equal(hinted(), 5);
      await queue.poll();
      assert.equal(hinted(), 7);
      assert.equal(await writesOf(() => queue.poll()), 0);
    });

    it('claims new tasks before it shows hints', async () => {
      let queue = await finished();
      edit({ 'Input Context': 'Use blue.' });
      addRows(1);
      google.state.grid[2][HEADER.indexOf('Status')] = 'New';
      let shownAtStart = null;
      run.atStart = () => {
        shownAtStart = cell('Notification');
      };
      await queue.poll();
      assert.equal(shownAtStart, REVIEW);
      assert.equal(cell('Notification'), `${REVIEW}\n${HINT}`);
    });

    it('takes the line away with the claim of a task that continues', async () => {
      let queue = await finished();
      edit({
        'Notification': 'My own note.',
        'Input Context': 'Use blue.',
      });
      await queue.poll();
      edit({ Status: 'New' });
      run = {
        state: 'running',
        atStart: () => {
          run.shown = cell('Notification');
        },
      };
      await queue.poll();
      assert.deepEqual(starts, [1, 2]);
      assert.equal(run.shown, 'My own note.');
    });

    it('lets rows whose write is always refused block neither later hints nor the archive', async () => {
      addRows(6);
      let queue = createQueue({ archiveBy: 'inst-1' });
      for (let count = 0; count < 4; count++) await queue.poll();
      run.state = 'done';
      for (let count = 0; count < 4; count++) await queue.poll();
      let [, first, ...later] = google.state.grid;
      google.state.grid.push(google.state.grid.splice(1, 1)[0]);
      let last = later.at(-1);
      first[HEADER.indexOf('Task #')] = '70';
      first[HEADER.indexOf('Input Context')] = 'Use blue.';
      await queue.poll();
      assert.ok(cell('Notification').includes(HINT));
      for (let row of later) row[HEADER.indexOf('Input Context')] = 'Use blue.';
      for (let row of later.slice(0, 5)) row[HEADER.indexOf('Notification')] = 'full';
      refusedText = 'full\\n';
      edit({
        'Status': 'Done',
        'Notification': `My own note.\n${HINT}`,
      });
      await pollOften(queue);
      assert.ok(String(last[HEADER.indexOf('Notification')]).includes(HINT));
      assert.deepEqual(google.state.history.slice(1).map(row => row[HEADER.indexOf('Notification')]), ['My own note.']);
    });

    it('archives a row whose notification column left the configuration', async () => {
      let queue = await finished({ archiveBy: 'inst-1' });
      edit({ 'Input Context': 'Use blue.' });
      await queue.poll();
      edit({ Status: 'Done' });
      await pollOften(createQueue({
        archiveBy: 'inst-1',
        fields: {
          notification: '',
        },
      }));
      assert.equal(google.state.history.length, 2);
    });
  });

  describe('after a hint whose write was stored without a confirmation', () => {
    let losses = {
      'the answer was lost': () => {
        google.state.failNextWrite = 'after';
      },
      'its check was refused': refused => {
        refused.armed = true;
      },
      'the app stopped before the journal': null,
    };
    let changes = {
      'takes the edit back': { 'Input Context': 'Use green.' },
      'sets Paused': { Status: 'Paused' },
      'sets Draft': { Status: 'Draft' },
      'sets Done': { Status: 'Done' },
      'sets Rejected': { Status: 'Rejected' },
    };
    for (let [loss, lose] of Object.entries(losses)) {
      for (let [action, change] of Object.entries(changes)) {
        it(`removes it when ${loss} and the owner ${action}`, async () => {
          let refused = refusingTheCheck();
          let queue = await finished({
            archiveBy: 'inst-1',
            fetch: refused.fetch,
          });
          edit({
            'Notification': 'My own note.',
            'Input Context': 'Use blue.',
          });
          lose?.(refused);
          await queue.poll();
          assert.equal(cell('Notification'), `My own note.\n${HINT}`);
          if (!lose) {
            let stored = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
            delete stored.tasks['T-7'].lateInput;
            fs.writeFileSync(journalFile(), JSON.stringify(stored));
          }
          edit(change);
          await pollOften(queue);
          let archived = google.state.history[1];
          assert.equal(Boolean(archived), ['Done', 'Rejected'].includes(change.Status));
          assert.equal(archived ? archived[HEADER.indexOf('Notification')] : cell('Notification'), 'My own note.');
        });
      }
    }
  });
});
