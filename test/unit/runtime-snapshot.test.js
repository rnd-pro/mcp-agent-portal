import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { attributeBrowsers } from '../../src/node/runtime-snapshot/attribution.js';
import { classifyOperations, createRuntimeSnapshotService, runtimeSnapshot } from '../../src/node/runtime-snapshot/index.js';
import { createRuntimeSampler } from '../../src/node/runtime-snapshot/sampler.js';
import { runtimeStatusView, verifiedRuntimeScope } from '../../src/node/runtime-snapshot/status-view.js';
import { renderRuntimeSnapshotText, scopeRuntimeSnapshot } from '../../src/node/runtime-snapshot/snapshot.js';

const T = 1_800_000_000_000;
const CHROME = 'Google Chrome for Testing';

function table(rows) {
  return {
    readAt: T + 10_000,
    rows: new Map(rows.map(row => [row.pid, row])),
  };
}

const ownerRow = { pid: 100, ppid: 1, pgid: 100, startedAt: T, name: 'node' };
const browserRow = { pid: 101, ppid: 100, pgid: 101, startedAt: T + 1000, name: CHROME };
const helperRow = { pid: 102, ppid: 101, pgid: 101, startedAt: T + 1100, name: `${CHROME} Helper (Renderer)` };
const run = { owner: { key: 'a1', projectId: 'agent-portal', taskId: 'T-119', agent: 'backend-engineer' }, identity: { pid: 100, startedAt: T, name: 'node' } };

function fakeSampler({ failure = null } = {}) {
  let listeners = new Set();
  return {
    start() {},
    stop() {},
    tick() {},
    latest: () => null,
    failure: () => failure,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(sample) {
      for (let listener of listeners) listener(sample);
    },
  };
}

function sampleOf(readAt, { rows = [ownerRow, browserRow, helperRow] } = {}) {
  return {
    readAt,
    durationMs: 42,
    rows,
    host: {
      cpu: { loadRatio1m: { value: 0.5, missing: null } },
      memory: {
        availableMb: { value: 6_000, missing: null },
        totalMb: { value: 16_000, missing: null },
      },
      swap: {
        usedMb: { value: 1024, missing: null },
        totalMb: { value: null, missing: 'not measured' },
      },
      disk: { freeMb: { value: null, missing: 'no disk reading' } },
    },
  };
}

function serviceWith(sampler, { ledgerDir = '/nonexistent-runtime-snapshot', recordsFile = '/nonexistent-runtime-snapshot/records.json', now = () => T + 20_000, appStatus = () => null } = {}) {
  return createRuntimeSnapshotService({
    ledgerDir: () => ledgerDir,
    recordsFile: () => recordsFile,
    appStatus,
    identity: () => ({}),
    sampler,
    now,
  });
}

describe('runtime snapshot', () => {
  it('shows a missing reading as unknown and a reading older than the limit as old, never as zero', () => {
    let sampler = fakeSampler();
    let service = serviceWith(sampler, { now: () => T + 200_000 });
    sampler.emit(sampleOf(T));
    let text = service.promptText({ kind: 'main' });
    assert.match(text, /load ratio per CPU 0\.50 \(\d{2}:\d{2}:\d{2}Z, old\)/);
    assert.match(text, /Disk: free unknown \(no disk reading\)/);
    assert.doesNotMatch(text, /free 0/);
    assert.match(text, /Swap: used 1\.0 GB \(\d{2}:\d{2}:\d{2}Z, old\) of unknown \(not measured\)/);
  });

  it('attributes a browser to its run while the run lives and keeps it as left over after the run ends', () => {
    let first = attributeBrowsers({ table: table([ownerRow, browserRow, helperRow]), runs: [run], records: [] });
    assert.deepEqual(first.items.map(item => [item.pid, item.state]), [[101, 'running']]);
    assert.equal(first.unattributed.length, 0, 'helpers are not counted as browsers');
    let later = attributeBrowsers({ table: table([ownerRow, browserRow, helperRow]), runs: [], records: first.records });
    assert.deepEqual(later.items.map(item => [item.pid, item.state, item.owner.taskId]), [[101, 'left_over', 'T-119']]);
  });

  it('never attributes a reused process id to the recorded owner and lists it as not attributed', () => {
    let reusedRow = { ...browserRow, startedAt: T + 3_600_000 };
    let stale = [{ pid: 101, startedAt: T + 1000, name: CHROME, owner: run.owner }];
    let result = attributeBrowsers({ table: table([ownerRow, reusedRow]), runs: [], records: stale });
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.unattributed.map(entry => [entry.pid, entry.name]), [[101, CHROME]]);
  });

  it('keeps the records and reports unknown, never left over, while the Agent Pool ledger is unreadable', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-snapshot-ledger-'));
    let recordsFile = path.join(dir, 'records.json');
    let recorded = [{ pid: 101, startedAt: T + 1000, name: CHROME, owner: run.owner }];
    fs.writeFileSync(recordsFile, JSON.stringify(recorded));
    fs.writeFileSync(path.join(dir, 'slots.json'), '{ damaged');
    try {
      let sampler = fakeSampler();
      let service = serviceWith(sampler, { ledgerDir: dir, recordsFile });
      sampler.emit(sampleOf(T + 10_000));
      let snapshot = service.current();
      assert.deepEqual(snapshot.browsers.items, []);
      assert.equal(snapshot.browsers.totals.leftOver.value, null);
      assert.match(snapshot.browsers.totals.leftOver.reason, /ledger not readable/);
      assert.deepEqual(JSON.parse(fs.readFileSync(recordsFile, 'utf8')), recorded);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives a caller that is not a verified orchestrator turn computer totals only', () => {
    let stateGraph = new Map([
      ['orchestrationMain', { chatId: 'chat-main' }],
      ['tasks/T-1', { chatId: 'chat-main' }],
      ['tasks/T-done', { chatId: 'chat-main', completedAt: T }],
    ]);
    let graph = { get: key => stateGraph.get(key) ?? null };
    assert.deepEqual(verifiedRuntimeScope({ stateGraph: graph, context: null }), { kind: 'totals' });
    assert.deepEqual(verifiedRuntimeScope({ stateGraph: graph, context: { verifiedSlug: 'backend-engineer', verifiedTaskId: 'T-1' } }), { kind: 'totals' });
    assert.deepEqual(verifiedRuntimeScope({ stateGraph: graph, context: { verifiedSlug: 'orchestrator', verifiedTaskId: 'T-done' } }), { kind: 'totals' });
    assert.deepEqual(verifiedRuntimeScope({ stateGraph: graph, context: { verifiedSlug: 'orchestrator', verifiedTaskId: 'T-unknown' } }), { kind: 'totals' });
    assert.deepEqual(verifiedRuntimeScope({ stateGraph: graph, context: { verifiedSlug: 'orchestrator', verifiedTaskId: 'T-1' } }), { kind: 'main' });
  });

  it('attributes a run whose recorded launcher name differs from the live program when PID and start time match', () => {
    let launched = { ...run, identity: { pid: 100, startedAt: T, name: 'env' } };
    let attributed = attributeBrowsers({ table: table([ownerRow, browserRow, helperRow]), runs: [launched], records: [] });
    assert.deepEqual(attributed.items.map(item => [item.pid, item.owner.taskId]), [[101, 'T-119']]);
    let reusedRun = { ...run, identity: { pid: 100, startedAt: T + 3_600_000, name: 'node' } };
    let refused = attributeBrowsers({ table: table([ownerRow, browserRow, helperRow]), runs: [reusedRun], records: [] });
    assert.deepEqual(refused.items, []);
    assert.deepEqual(refused.unattributed.map(entry => entry.pid), [101]);
  });

  it('does not count a running slot whose root is gone as running, and keeps its browser left over', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-'));
    let recordsFile = path.join(dir, 'records.json');
    fs.writeFileSync(path.join(dir, 'slots.json'), JSON.stringify({ slots: { k1: { status: 'running', project: 'agent-portal', identity: { pid: 555, startedAt: T, name: 'node' } } } }));
    fs.writeFileSync(recordsFile, JSON.stringify([{ pid: 101, startedAt: T + 1000, name: CHROME, owner: { key: 'k1', projectId: 'agent-portal', taskId: null, cardId: null, agent: null } }]));
    let sampler = fakeSampler();
    let service = serviceWith(sampler, { ledgerDir: dir, recordsFile });
    sampler.emit(sampleOf(T + 10_000, { rows: [browserRow, helperRow] }));
    let snapshot = service.current();
    assert.equal(snapshot.agents.running.value, 0);
    assert.deepEqual(snapshot.agents.items, []);
    assert.deepEqual(snapshot.browsers.items.map(item => [item.pid, item.state]), [[101, 'left_over']]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('shows a running slot without a usable identity as unknown, never as running or left over', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-'));
    let recordsFile = path.join(dir, 'records.json');
    fs.writeFileSync(path.join(dir, 'slots.json'), JSON.stringify({ slots: { k2: { status: 'running', project: 'agent-portal' } } }));
    fs.writeFileSync(recordsFile, JSON.stringify([{ pid: 101, startedAt: T + 1000, name: CHROME, owner: { key: 'k2', projectId: 'agent-portal', taskId: null, cardId: null, agent: null } }]));
    let sampler = fakeSampler();
    let service = serviceWith(sampler, { ledgerDir: dir, recordsFile });
    sampler.emit(sampleOf(T + 10_000, { rows: [browserRow, helperRow] }));
    let snapshot = service.current();
    assert.equal(snapshot.agents.running.value, null);
    assert.match(snapshot.agents.running.reason, /unknown state/);
    assert.deepEqual(snapshot.agents.items.map(item => item.state), ['unknown']);
    assert.deepEqual(snapshot.browsers.items.map(item => [item.pid, item.state]), [[101, 'unknown']]);
    assert.equal(snapshot.browsers.totals.running.value, null);
    assert.equal(snapshot.browsers.totals.leftOver.value, null);
    assert.match(snapshot.browsers.totals.running.reason, /1 browsers with unknown state/);
    assert.match(renderRuntimeSnapshotText(snapshot, T + 20_000), /Browsers: unknown \(1 browsers with unknown state\)/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports the update state as unknown until the monitor has checked, and keeps offers and errors visible', () => {
    let status = (overrides) => ({ managed: true, checkedAt: null, offer: null, error: null, ...overrides });
    let stateOf = (appStatus) => {
      let sampler = fakeSampler();
      let service = serviceWith(sampler, { appStatus: () => appStatus });
      sampler.emit(sampleOf(T + 10_000));
      return service.current().app.update;
    };
    let never = stateOf(status());
    assert.equal(never.state.value, null);
    assert.equal(never.state.reason, 'no check yet');
    let neverSampler = fakeSampler();
    let neverService = serviceWith(neverSampler, { appStatus: () => status() });
    neverSampler.emit(sampleOf(T + 10_000));
    assert.match(neverService.promptText({ kind: 'main' }), /update state unknown \(no check yet\), checked unknown \(no check yet\)/);
    let checked = stateOf(status({ checkedAt: T + 5_000 }));
    assert.equal(checked.state.value, 'no update offered');
    assert.equal(checked.state.at, T + 5_000);
    assert.equal(stateOf(status({ error: 'check_failed' })).state.value, 'check failed');
    assert.equal(stateOf(status({ managed: false, unmanagedReason: 'not_managed_bundle' })).state.value, 'not managed');
    assert.equal(stateOf(status({ offer: { version: '9.9.9' } })).state.value, 'update available');
  });

  it('lists no not-attributed PID in a project or totals scope and says so in the text', () => {
    let sampler = fakeSampler();
    let service = serviceWith(sampler);
    sampler.emit(sampleOf(T + 10_000, { rows: [ownerRow, browserRow, helperRow, { pid: 77, ppid: 1, pgid: 77, startedAt: T, name: CHROME }] }));
    let snapshot = service.current();
    assert.ok(snapshot.browsers.unattributed.some(entry => entry.pid === 77));
    let project = scopeRuntimeSnapshot(snapshot, { kind: 'project', projectId: 'agent-portal' });
    let totals = scopeRuntimeSnapshot(snapshot, { kind: 'totals' });
    assert.deepEqual(project.browsers.unattributed, []);
    assert.deepEqual(totals.browsers.unattributed, []);
    assert.ok(scopeRuntimeSnapshot(snapshot, { kind: 'main' }).browsers.unattributed.some(entry => entry.pid === 77));
    let projectText = renderRuntimeSnapshotText(project, T + 20_000);
    assert.doesNotMatch(projectText, /pid 77/);
    assert.match(projectText, /Not attributed browsers: \d+ .*listed for the Workspace Coordinator only/);
    assert.match(renderRuntimeSnapshotText(scopeRuntimeSnapshot(snapshot, { kind: 'main' }), T + 20_000), /pid 77/);
  });

  it('shows a project orchestrator only its own browser and operation items and the computer totals', () => {
    let sampler = fakeSampler();
    let service = serviceWith(sampler);
    sampler.emit(sampleOf(T + 10_000));
    let snapshot = service.current();
    let own = { projectId: 'agent-portal', taskId: 'T-119', agent: null, state: 'running' };
    let other = { projectId: 'other', taskId: 'T-2', agent: null, state: 'running' };
    let scoped = scopeRuntimeSnapshot({
      ...snapshot,
      browsers: { ...snapshot.browsers, items: [{ kind: 'browser', pid: 101, startedAt: T + 1000, ...own }, { kind: 'browser', pid: 7, startedAt: T, ...other }] },
      operations: { ...snapshot.operations, items: [{ kind: 'test', pid: 300, startedAt: T, ...own }, { kind: 'build', pid: 301, startedAt: T, ...other }] },
    }, { kind: 'project', projectId: 'agent-portal' });
    assert.equal(scoped.browsers.items.length, 1);
    assert.equal(scoped.browsers.otherProjects, 1);
    assert.equal(scoped.operations.items.length, 1);
    assert.equal(scoped.operations.otherProjects, 1);
    let text = renderRuntimeSnapshotText(scoped, T + 20_000);
    assert.doesNotMatch(text, /task T-2\b/);
    assert.match(text, /items not in this project counted only/);
  });

  it('renders about fifteen lines, caps long lists and never suggests stopping a process', () => {
    let items = Array.from({ length: 9 }, (_, index) => ({ kind: 'browser', pid: 500 + index, startedAt: T, projectId: 'agent-portal', taskId: `T-${index}`, agent: null, state: 'left_over' }));
    let service = serviceWith(fakeSampler());
    let snapshot = { ...service.current(), browsers: { ...service.current().browsers, items } };
    let text = renderRuntimeSnapshotText(snapshot, T);
    assert.ok(text.split('\n').length <= 16, `text has ${text.split('\n').length} lines`);
    assert.match(text, /\+6 more, see get_orchestrator_status/);
    assert.match(text, /Lists give no permission to stop anything/);
    assert.doesNotMatch(text, /(?<!never )safe to stop/);
  });

  it('marks the sampler as failed and restarts its worker at the next tick after a timeout', async () => {
    let created = 0;
    let terminated = 0;
    let sampler = createRuntimeSampler({
      timeoutMs: 20,
      intervalMs: 60_000,
      createWorker: () => {
        created += 1;
        return {
          on() {},
          postMessage() {},
          unref() {},
          terminate() { terminated += 1; },
        };
      },
    });
    sampler.tick();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(terminated, 1);
    assert.match(sampler.failure(), /no reading within 0\.02 s/);
    sampler.tick();
    assert.equal(created, 2);
    sampler.stop();
  });

  it('keeps the last good snapshot when a reading cannot be processed, names the cause, and recovers', () => {
    let sampler = fakeSampler();
    let damaged = false;
    let service = createRuntimeSnapshotService({
      ledgerDir: () => '/nonexistent-runtime-snapshot',
      recordsFile: () => '/nonexistent-runtime-snapshot/records.json',
      appStatus: () => null,
      identity: () => ({}),
      sampler,
      now: () => T + 200_000,
      pausedRuns: () => {
        if (damaged) throw new Error('damaged run record\nsecond line');
        return [];
      },
    });
    sampler.emit(sampleOf(T));
    damaged = true;
    assert.doesNotThrow(() => sampler.emit(sampleOf(T + 190_000)));
    assert.equal(service.current().cpu.loadRatio.at, T);
    let text = service.promptText({ kind: 'main' });
    assert.match(text, /load ratio per CPU 0\.50 \(\d{2}:\d{2}:\d{2}Z, old\)/);
    assert.match(text, /failure now: reading not processed: damaged run record \(\d{2}:\d{2}:\d{2}Z\)/);
    damaged = false;
    sampler.emit(sampleOf(T + 195_000));
    assert.equal(service.current().sampler.failure, null);
    assert.equal(service.current().cpu.loadRatio.at, T + 195_000);
  });

  it('says that the runtime state is unknown, with the reason, when the block cannot be built', (t) => {
    let service = createRuntimeSnapshotService({
      sampler: fakeSampler(),
      appStatus: () => {
        throw new Error('update monitor damaged');
      },
      identity: () => ({}),
    });
    assert.match(service.promptText({ kind: 'main' }), /^Runtime snapshot at .* is unknown \(update monitor damaged\)/);
    t.mock.method(runtimeSnapshot, 'current', () => {
      throw new Error('snapshot damaged');
    });
    let view = runtimeStatusView({ stateGraph: { get: () => null } });
    assert.match(view.text, /is unknown \(snapshot damaged\)/);
    assert.equal(view.snapshot, null);
  });

  it('goes on with the other subscribers and the next check when a subscriber throws, and tells failed checks', (t) => {
    let logged = t.mock.method(console, 'error', () => {});
    let handlers = {};
    let posted = 0;
    let sampler = createRuntimeSampler({
      createWorker: () => ({
        on(event, handler) { handlers[event] = handler; },
        postMessage() { posted += 1; },
        unref() {},
        terminate() {},
      }),
    });
    let told = [];
    sampler.subscribe(() => { throw new Error('damaged'); });
    sampler.subscribe(() => told.push('reading'));
    sampler.subscribeChecks(() => { throw new Error('damaged'); });
    sampler.subscribeChecks(() => told.push('check'));
    sampler.tick();
    handlers.message({ host: {}, hostReadAt: T, rows: [], tableReadAt: T, tableError: null, durationMs: 1 });
    assert.deepEqual(told.splice(0), ['reading', 'check']);
    sampler.tick();
    handlers.message({ error: 'no host reading' });
    assert.deepEqual(told.splice(0), ['check']);
    sampler.tick();
    handlers.error(new Error('worker ended'));
    assert.deepEqual(told.splice(0), ['check']);
    assert.match(sampler.failure(), /worker ended/);
    sampler.tick();
    handlers.exit(1);
    assert.deepEqual(told.splice(0), ['check']);
    assert.equal(posted, 4);
    assert.equal(logged.mock.callCount(), 5);
    sampler.stop();
  });

  it('classifies operations by identity: reused or gone processes have no item, unknown identities are not claimed', () => {
    let lease = (overrides) => ({
      profile: 'build',
      state: 'running',
      process: { rootPid: 100, startedAt: T, name: 'node' },
      ...overrides,
    });
    let leases = [
      lease({ process: { rootPid: 100, startedAt: T, name: 'node' } }),
      lease({ state: 'orphaned', process: { rootPid: 100, startedAt: T, name: 'node' } }),
      lease({ process: { rootPid: 100, startedAt: T + 3_600_000, name: 'node' } }),
      lease({ process: { rootPid: 999, startedAt: T, name: 'node' } }),
      lease({ process: null }),
    ];
    let items = classifyOperations(leases, table([ownerRow]));
    assert.deepEqual(items.map(item => item.state), ['running', 'left_over', 'unknown']);
    assert.equal(items[2].pid, null);
  });
});
