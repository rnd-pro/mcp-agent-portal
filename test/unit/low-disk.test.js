import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { readConfig } from '../../src/node/config-store.js';
import { createLowDiskWatch, lowDiskThresholdMb } from '../../src/node/low-disk.js';
import { createSettingsRoutes } from '../../src/node/server/routes/settings-routes.js';
import { installBoardNotifier } from '../../web/common/board-notifier.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';
import { createNotificationDebouncer } from 'symbiote-ui/notifications';

const GB = 1024;

describe('low disk warning', () => {
  let freeMb;
  let reads;
  let watch;
  let subscribers;

  beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: 1000 });
    freeMb = 40 * GB;
    reads = 0;
    subscribers = new Set();
    watch = createLowDiskWatch({
      readFreeMb: () => {
        reads += 1;
        if (freeMb === 'error') throw new Error('no reading');
        return freeMb;
      },
      readThresholdMb: () => 15 * GB,
      subscribe: listener => {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
    });
  });

  function runtimeCheck() {
    for (let listener of [...subscribers]) listener();
  }

  afterEach(() => mock.timers.reset());

  function after(value) {
    freeMb = value;
    mock.timers.tick(60_000);
    return watch.current();
  }

  it('is one episode while the free space moves around the threshold, and ends by itself above it', () => {
    assert.equal(watch.current(), null);
    let started = after(14.5 * GB);
    assert.equal(started.freeGb, 14);
    assert.deepEqual(after(16 * GB), { freeGb: 16, since: started.since });
    assert.deepEqual(after(13 * GB), { freeGb: 13, since: started.since });
    assert.equal(after(18 * GB), null);
    assert.equal(after(16 * GB), null);
    assert.notEqual(after(14 * GB).since, started.since);
  });

  it('keeps its state without a reading', () => {
    let low = after(10 * GB);
    assert.equal(after(null), low);
    assert.equal(after('error'), low);
  });

  it('reads at most once a minute, and is checked at the runtime snapshot tick only while it is followed', () => {
    let told = 0;
    watch.current();
    watch.current();
    assert.equal(reads, 1);
    mock.timers.tick(300_000);
    assert.equal(reads, 1);
    let stops = [
      watch.follow(() => { told += 1; }),
      watch.follow(() => {}),
    ];
    assert.equal(subscribers.size, 1, 'one subscription serves every follower');
    freeMb = 10 * GB;
    runtimeCheck();
    runtimeCheck();
    assert.equal(told, 1, 'an unchanged state is not told again');
    for (let stop of stops) stop();
    assert.equal(subscribers.size, 0);
  });

  it('takes the threshold from the host settings', () => {
    assert.equal(lowDiskThresholdMb(undefined), 15 * GB);
    assert.equal(lowDiskThresholdMb({ reserve: { diskMb: 20 * GB } }), 30 * GB);
    assert.equal(lowDiskThresholdMb({ lowDiskWarningMb: 5000 }), 5000);
    assert.equal(lowDiskThresholdMb({ lowDiskWarningMb: 0 }), 0);
    assert.equal(lowDiskThresholdMb({ reserve: { diskMb: 0 } }), 15 * GB, 'no reserve does not turn the warning off');
  });

  it('refuses an unusable threshold when settings are saved, and keeps the saved ones', async () => {
    let save = async (lowDiskWarningMb) => {
      let answer = { body: '' };
      let body = { agentPortal: { hostResources: { lowDiskWarningMb } } };
      await createSettingsRoutes()['POST /api/settings'](Readable.from([JSON.stringify(body)]), {
        writeHead(status) { answer.status = status; },
        end(text) { answer.body = text; },
      });
      return answer;
    };
    assert.equal((await save(5000)).status, 200);
    for (let value of ['5000', -1, null, true]) {
      let answer = await save(value);
      assert.equal(answer.status, 400);
      assert.match(answer.body, /lowDiskWarningMb/);
      assert.equal(lowDiskThresholdMb({ lowDiskWarningMb: value }), 15 * GB);
    }
    assert.equal(readConfig().agentPortal.hostResources.lowDiskWarningMb, 5000);
  });

  it('reports nothing before the runtime snapshot has a disk reading', () => {
    assert.equal(createLowDiskWatch({ readThresholdMb: () => Number.MAX_SAFE_INTEGER }).current(), null);
  });

  it('notifies once for each episode, whichever board shows it', () => {
    configurePortalLocalization({ locale: 'en' });
    let onLoaded;
    let queued = createNotificationDebouncer({ onFlush: () => {} });
    let told = [];
    installBoardNotifier({
      documentRef: {
        addEventListener: (_type, listener) => { onLoaded = listener; },
      },
      getWidget: () => ({
        notify: event => { if (queued.push(event) !== false) told.push(event.message); },
      }),
    });
    let load = (boardId, lowDisk) => onLoaded({
      detail: {
        board: normalizeWorkflowBoardPayload({ projection: { board: { id: boardId }, columns: [], lowDisk } }),
      },
    });
    let first = { freeGb: 14, since: 1 };
    load('a', first);
    assert.equal(told.length, 0, 'a page opened during a warning shows the banner only');
    load('a', null);
    load('a', { freeGb: 14, since: 2 });
    load('b', { freeGb: 13, since: 2 });
    load('a', { freeGb: 12, since: 2 });
    load('a', null);
    load('b', { freeGb: 11, since: 3 });
    assert.equal(told.length, 2);
    assert.match(told[0], /14 GB free/);
    assert.match(told[1], /11 GB free/);
    queued.dispose?.();
  });
});
