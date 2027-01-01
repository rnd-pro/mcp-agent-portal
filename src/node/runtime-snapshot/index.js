// The runtime snapshot service: joins the worker readings with the Agent Pool ledger (running agents, queue, tests,
// builds and servers), the identity attribution of browsers, and the desktop update status. Readers of prompts and
// status get the last snapshot; nothing waits for a new reading, and no model is called.
import fs from 'node:fs';
import path from 'node:path';

import { writeJsonAtomic } from '../ops/file-lock.js';
import { portalStateDir, portalStatePath } from '../ops/portal-paths.js';
import { runtimeContinuity, runtimeIdentity } from '../runtime-continuity/runtime-continuity.js';
import { ACTIVE_STATES } from '../../../packages/agent-pool-mcp/src/operations/lease-scheduler.js';
import { readLedgerFile } from '../../../packages/agent-pool-mcp/src/operations/operation-records.js';
import { BUILT_IN_PROFILES } from '../../../packages/agent-pool-mcp/src/operations/profiles.js';
import { readTaskResult } from '../../../packages/agent-pool-mcp/src/runner/result-store.js';
import { attributeBrowsers, rootState, runOwnerOfProcess } from './attribution.js';
import { backendMemoryReaders, readBackendMemory } from './backend-memory.js';
import { reportFailure } from './failure.js';
import { pausedRunsOf } from './paused-run-binding.js';
import { pausedRunItems } from './paused-runs.js';
import { createRuntimeSampler } from './sampler.js';
import { stoppedCardsOf } from './stopped-card-binding.js';
import { existingStateGraph } from '../state-graph.js';
import { taskOwnerOf } from './task-binding.js';
import {
  reading,
  clock,
  freshness,
  renderRuntimeSnapshotText,
  SAMPLE_LIMIT_MS,
  scopeRuntimeSnapshot,
  unknownRuntimeText,
} from './snapshot.js';

/**
 * @typedef {import('./snapshot.js').RuntimeSnapshot} RuntimeSnapshot
 */

/**
 * @param {string} file
 * @returns {any}
 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {object} identity
 * @returns {boolean}
 */
function validIdentity(identity) {
  return Number.isSafeInteger(identity?.pid) && identity.pid > 0 && Number.isFinite(identity.startedAt)
    && typeof identity.name === 'string' && identity.name.length > 0;
}

/**
 * The Agent Pool kind of a lease: tests and builds by their profile, servers by the dev-server profile or a shared
 * service. The profile is resolved from the built-in table only.
 * @param {{profile?: string, share?: unknown}} lease
 * @returns {'test'|'build'|'server'|null}
 */
export function operationKind(lease) {
  if (BUILT_IN_PROFILES[lease?.profile]?.test) return 'test';
  if (['build', 'native-build'].includes(lease?.profile)) return 'build';
  if (lease?.profile === 'dev-server' || lease?.share) return 'server';
  return null;
}

/**
 * The owner of an operation by process identity: its holder or its root process inside a live run's tree, else the
 * workflow task named by the lease. Without either, the owner is null; the lease's project label is never used.
 * @param {object} lease
 * @param {{table: {rows: Map<number, object>}|null, runs: import('./attribution.js').OwnedRun[], taskOwner: (taskId: string) => ({projectId: string|null, cardId: string|null}|null)}} context
 * @returns {import('./attribution.js').RunOwner}
 */
function operationOwner(lease, { table, runs, taskOwner }) {
  let identities = [
    lease.holder ? { pid: lease.holder.pid, startedAt: lease.holder.startedAt, name: lease.holder.name } : null,
    lease.process ? { pid: lease.process.rootPid, startedAt: lease.process.startedAt, name: lease.process.name } : null,
  ].filter(identity => validIdentity(identity));
  let fromRun = table ? identities.map(identity => runOwnerOfProcess(identity, table, runs)).find(Boolean) : null;
  if (fromRun) return fromRun;
  let task = lease.taskId ? taskOwner(lease.taskId) : null;
  return {
    key: null,
    projectId: task?.projectId ?? null,
    taskId: task ? lease.taskId : null,
    cardId: task?.cardId ?? null,
    agent: null,
  };
}

/**
 * Agent Pool operations as items. An active lease whose process is alive is running, or left over when the lease is
 * orphaned. A process that is gone or reused has no item. A lease without a usable identity, or whose identity cannot
 * be read, is unknown: it is never counted as running or left over. A waiting lease is queued.
 * @param {object[]} leases
 * @param {{rows: Map<number, object>}} table
 * @param {{rows: Map<number, object>}|null} table null when the process table was not read: every active lease is unknown
 * @param {{runs?: import('./attribution.js').OwnedRun[], taskOwner?: (taskId: string) => ({projectId: string|null, cardId: string|null}|null)}} [context]
 * @returns {Array<import('./snapshot.js').RuntimeItem>}
 */
export function classifyOperations(leases, table, { runs = [], taskOwner = () => null } = {}) {
  return leases.flatMap(lease => {
    let kind = operationKind(lease);
    if (!kind) return [];
    let owner = operationOwner(lease, { table, runs, taskOwner });
    let base = {
      kind,
      projectId: owner.projectId,
      taskId: owner.taskId,
      cardId: owner.cardId,
      agent: owner.agent,
      pid: null,
      startedAt: null,
    };
    if (lease.state === 'waiting') return [{ ...base, state: 'queued' }];
    if (!ACTIVE_STATES.includes(lease.state)) return [];
    if (!table) return [{ ...base, state: 'unknown' }];
    let identity = {
      pid: lease.process?.rootPid,
      startedAt: lease.process?.startedAt,
      name: lease.process?.name,
    };
    if (!validIdentity(identity)) return [{ ...base, state: 'unknown' }];
    let identityResult = rootState(identity, table);
    if (identityResult === 'gone' || identityResult === 'reused') return [];
    if (identityResult !== 'alive') return [{ ...base, state: 'unknown' }];
    let state = lease.state === 'orphaned' ? 'left_over' : 'running';
    return [{ ...base, pid: identity.pid, startedAt: identity.startedAt, state }];
  });
}

/**
 * Running and waiting slots of the Agent Pool ledger (the same file load-reconcile reads). An unreadable ledger is
 * reported with its reason; it never reads as an empty ledger.
 * @param {string} dir
 * @returns {{running: Array<{key: string, projectId: string|null, taskId: string|null, agent: string|null, identity: object|null}>, leases: object[], waiting: number|null, reason: string|null}}
 */
function readSlots(dir) {
  let file;
  try {
    file = readLedgerFile(dir);
  } catch (error) {
    return {
      running: [],
      leases: [],
      waiting: null,
      reason: reportFailure('Agent Pool ledger not readable', error),
    };
  }
  let running = Object.entries(file.slots)
    .filter(([, slot]) => slot?.status === 'running')
    .map(([key, slot]) => ({
      key: slot.admissionId ?? key,
      projectId: slot.project ?? null,
      taskId: slot.taskId ?? null,
      agent: slot.agent ?? null,
      identity: validIdentity(slot.identity) ? slot.identity : null,
    }));
  return {
    running,
    leases: Object.values(file.operations),
    waiting: Object.keys(file.waiters).length,
    reason: null,
  };
}

/**
 * An offer or an error is shown as it is. Without one, a managed monitor that has never checked is unknown, not
 * "no update offered": nothing was measured.
 * @param {object} status the desktop update monitor's status()
 * @returns {import('./snapshot.js').Reading}
 */
function updateState(status) {
  let checkedAt = status.checkedAt ?? null;
  if (status.offer) return reading('update available', null, checkedAt, 'no check yet');
  if (status.error) return reading('check failed', null, checkedAt, 'no check yet');
  if (!status.managed) return reading('not managed', null, checkedAt, 'no check yet');
  if (checkedAt === null) return reading(null, null, null, 'no check yet');
  return reading('no update offered', null, checkedAt, 'no check yet');
}

/**
 * The build identity and the desktop update state. The build identity is read when the snapshot is taken; the update
 * state carries the time of the update monitor's last check.
 * @param {object} identity
 * @param {object|null} status the desktop update monitor's status()
 * @param {number} at
 * @returns {{version: object, commit: object, update: {state: object, checkedAt: object}}}
 */
function appGroup(identity, status, at) {
  let checkedAt = status?.checkedAt ?? null;
  let state = !status ? reading(null, null, null, 'update monitor not running') : updateState(status);
  return {
    version: reading(identity?.version ?? null, null, at, 'version not in build identity'),
    commit: reading(identity?.commit ?? null, null, at, 'commit not in build identity'),
    update: {
      state,
      checkedAt: reading(checkedAt, 'epoch ms', checkedAt, 'no check yet'),
    },
  };
}

/**
 * @param {object} input
 * @returns {RuntimeSnapshot}
 */
function assembleSnapshot({ sample, failure, slots, operations, attribution, identityFailure = null, paused, stopped, app, backend, at }) {
  let sampledAt = sample?.readAt ?? null;
  let missing = failure ?? 'not sampled yet';
  let signal = (value, unit) => reading(value?.value ?? null, unit, sampledAt, value?.missing ?? missing);
  let host = sample?.host;
  let slotsUnknown = slots.reason ?? null;
  let attributionUnknown = slotsUnknown ?? identityFailure ?? (attribution ? null : missing);
  let browsers = attribution?.items ?? [];
  let browserItems = browsers.map(item => ({
    kind: 'browser',
    pid: item.pid,
    startedAt: item.startedAt,
    projectId: item.owner.projectId,
    taskId: item.owner.taskId,
    cardId: item.owner.cardId ?? null,
    agent: item.owner.agent,
    state: item.state,
  }));
  let agents = slots.agents ?? [];
  let agentsUnknown = agents.filter(slot => slot.state === 'unknown').length;
  let pausedTasks = new Set(paused.items.map(item => item.taskId).filter(Boolean));
  let agentItems = agents.filter(slot => !pausedTasks.has(slot.taskId)).map(slot => ({
    kind: 'agent',
    pid: slot.identity?.pid ?? null,
    startedAt: slot.identity?.startedAt ?? null,
    projectId: slot.projectId,
    taskId: slot.taskId,
    cardId: slot.cardId ?? null,
    agent: slot.agent,
    state: slot.state === 'alive' ? 'running' : 'unknown',
  }));
  let count = (kind, state) => operations.filter(item => item.kind === kind && item.state === state).length;
  let unknownCount = kind => operations.filter(item => item.kind === kind && item.state === 'unknown').length;
  let opReading = (kind, state) => {
    if (slotsUnknown) return reading(null, null, null, slotsUnknown);
    if (state === 'running' && identityFailure) return reading(null, null, null, identityFailure);
    let unknown = state === 'running' ? unknownCount(kind) : 0;
    if (unknown > 0) return reading(null, null, at, `${unknown} ${kind} with unknown state`);
    return reading(count(kind, state), state, at);
  };
  let runningBrowsers = browsers.filter(item => item.state === 'running').length;
  let leftOverBrowsers = browsers.filter(item => item.state === 'left_over').length;
  let unknownBrowsers = browsers.filter(item => item.state === 'unknown').length;
  let browserTotal = (count, state) => {
    if (attributionUnknown) return reading(null, null, null, attributionUnknown);
    if (unknownBrowsers > 0) return reading(null, null, at, `${unknownBrowsers} browsers with unknown state`);
    return reading(count, state, at);
  };
  return {
    takenAt: at,
    sampler: {
      durationMs: reading(sample?.durationMs ?? null, 'ms', sampledAt, missing),
      joinMs: reading(null, 'ms', null, 'not measured yet'),
      failure,
    },
    cpu: { loadRatio: signal(host?.cpu?.loadRatio1m, 'per CPU') },
    memory: {
      availableMb: signal(host?.memory?.availableMb, 'MB'),
      totalMb: signal(host?.memory?.totalMb, 'MB'),
    },
    swap: {
      usedMb: signal(host?.swap?.usedMb, 'MB'),
      totalMb: signal(host?.swap?.totalMb, 'MB'),
    },
    disk: { freeMb: signal(host?.disk?.freeMb, 'MB') },
    agents: {
      running: slotsUnknown || identityFailure ? reading(null, null, null, slotsUnknown ?? identityFailure)
        : agentsUnknown > 0 ? reading(null, null, at, `${agentsUnknown} agents with unknown state`)
          : reading(agents.length, 'agents', at),
      items: agentItems,
      otherProjects: 0,
    },
    queue: { waiting: slotsUnknown ? reading(null, null, null, slotsUnknown) : reading(slots.waiting, 'waiting', at) },
    pausedRuns: {
      count: reading(paused.reason ? null : paused.items.length, 'runs', at, paused.reason ?? undefined),
      items: paused.items,
      otherProjects: 0,
    },
    stoppedCards: {
      count: reading(stopped.reason ? null : stopped.items.length, 'cards', at, stopped.reason ?? undefined),
      items: stopped.items,
      otherProjects: 0,
    },
    operations: {
      tests: { running: opReading('test', 'running'), queued: opReading('test', 'queued') },
      builds: { running: opReading('build', 'running'), queued: opReading('build', 'queued') },
      servers: { running: opReading('server', 'running') },
      items: operations,
      otherProjects: 0,
    },
    browsers: {
      items: browserItems,
      totals: {
        running: browserTotal(runningBrowsers, 'running'),
        leftOver: browserTotal(leftOverBrowsers, 'left over'),
      },
      notAttributed: attributionUnknown ? reading(null, null, null, attributionUnknown) : reading(attribution.unattributed.length, 'browsers', at),
      unattributed: attribution?.unattributed ?? [],
      otherProjects: 0,
    },
    app,
    backend,
    scope: { kind: 'main' },
  };
}

/**
 * @param {object} [options]
 * @param {() => string} [options.ledgerDir]
 * @param {() => string} [options.recordsFile]
 * @param {() => object|null} [options.appStatus]
 * @param {() => object} [options.identity]
 * @param {ReturnType<typeof createRuntimeSampler>} [options.sampler]
 * @param {() => number} [options.now]
 * @param {(taskId: string) => ({projectId: string|null, cardId: string|null}|null)} [options.taskOwner]
 * @param {() => Array<import('./paused-runs.js').PausedRunInput>} [options.pausedRuns]
 * @param {() => ReturnType<typeof stoppedCardsOf>} [options.stoppedCards]
 */
export function createRuntimeSnapshotService({
  ledgerDir = () => process.env.AGENT_POOL_LEDGER_DIR || path.join(portalStateDir(), 'agent-pool-ledger'),
  recordsFile = () => portalStatePath(['runtime-snapshot', 'attribution.json']),
  appStatus = () => runtimeContinuity()?.desktopUpdates?.status() ?? null,
  identity = () => runtimeIdentity(),
  sampler = createRuntimeSampler(),
  now = () => Date.now(),
  taskOwner = () => null,
  pausedRuns = () => [],
  stoppedCards = () => [],
  backendReaders = () => backendMemoryReaders(null),
} = {}) {
  let records = null;
  let persisted = '[]';
  let latest = null;
  let latestAt = null;
  let attributionFailure = null;
  let joinFailure = null;

  // The failure now: the sampler's, else the last reading that could not be processed, else the attribution's.
  function currentFailure() {
    return sampler.failure() ?? joinFailure ?? attributionFailure;
  }

  function loadRecords() {
    if (records) return records;
    let stored = readJson(recordsFile());
    records = Array.isArray(stored) ? stored : [];
    persisted = JSON.stringify(records);
    return records;
  }

  function persist(next) {
    let text = JSON.stringify(next);
    if (text === persisted) return;
    writeJsonAtomic(recordsFile(), next);
    persisted = text;
  }

  // Runs in the worker's message handler: an exception that leaves it would end the backend.
  function onSample(sample) {
    try {
      joinFailure = null;
      join(sample);
    } catch (error) {
      joinFailure = `${reportFailure('reading not processed', error)} at ${clock(now())}`;
    }
  }

  function backend(at) {
    return readBackendMemory(backendReaders(), at, (error, what) => reportFailure(`${what} not readable`, error));
  }

  // A failure here leaves the readings of the computer and of the other groups as they are.
  function pausedGroup(context) {
    try {
      return { items: pausedRunItems(pausedRuns(), context), reason: null };
    } catch (error) {
      return { items: [], reason: reportFailure('paused runs not readable', error) };
    }
  }

  function stoppedGroup() {
    try {
      return { items: stoppedCards(), reason: null };
    } catch (error) {
      return { items: [], reason: reportFailure('stopped cards not readable', error) };
    }
  }

  function join(sample) {
    let joinStart = performance.now();
    let at = now();
    let dir = ledgerDir();
    let slots = readSlots(dir);
    let identityFailure = sample.rows ? null : (sample.tableError ?? 'process table not read');
    let table = sample.rows
      ? { readAt: sample.tableReadAt ?? sample.readAt, rows: new Map(sample.rows.map(row => [row.pid, row])) }
      : null;
    let attribution = null;
    slots.running = slots.running.map(slot => {
      let owner = slot.taskId ? taskOwner(slot.taskId) : null;
      return { ...slot, cardId: owner?.cardId ?? null, agent: slot.agent ?? owner?.agent ?? null };
    });
    let runs = slots.running
      .filter(slot => slot.identity)
      .map(slot => ({
        owner: {
          key: slot.key,
          projectId: slot.projectId,
          taskId: slot.taskId,
          cardId: slot.cardId,
          agent: slot.agent,
        },
        identity: slot.identity,
      }));
    let liveRuns = table ? runs.filter(run => rootState(run.identity, table) === 'alive') : [];
    let unknownKeys = new Set(slots.running.filter(slot => !slot.identity).map(slot => slot.key));
    slots.agents = table
      ? slots.running
        .map(slot => ({ ...slot, state: slot.identity ? rootState(slot.identity, table) : 'unknown' }))
        .filter(slot => slot.state === 'alive' || slot.state === 'unknown')
      : [];
    if (slots.reason) {
      attributionFailure = `browser attribution unknown while the ledger is unreadable; records kept`;
    } else if (table) {
      try {
        attribution = attributeBrowsers({ table, runs: liveRuns, unknownKeys, records: loadRecords() });
        records = attribution.records;
        persist(records);
        attributionFailure = null;
      } catch (error) {
        attributionFailure = reportFailure('browser attribution failed', error);
      }
    }
    let paused = pausedGroup({
      now: at,
      slots: { running: slots.running, reason: slots.reason },
      table,
      readResult: taskId => readTaskResult(taskId, { dir }),
    });
    latest = assembleSnapshot({
      sample,
      failure: currentFailure(),
      slots,
      operations: classifyOperations(slots.leases, table, { runs: liveRuns, taskOwner }),
      attribution,
      identityFailure,
      paused,
      stopped: stoppedGroup(),
      app: appGroup(identity(), appStatus(), at),
      backend: backend(at),
      at,
    });
    let joinMs = performance.now() - joinStart;
    latest = { ...latest, sampler: { ...latest.sampler, joinMs: reading(joinMs, 'ms', at) } };
    latestAt = at;
  }

  sampler.subscribe(onSample);

  return {
    start() {
      sampler.start();
    },
    stop() {
      sampler.stop();
    },
    subscribeChecks: listener => sampler.subscribeChecks(listener),
    /**
     * @returns {number|null} the free space of the last reading; null without a reading or when it is old
     */
    diskFreeMb() {
      let sample = sampler.latest();
      let freeMb = reading(sample?.host?.disk?.freeMb?.value, 'MB', sample?.readAt);
      return freshness(freeMb, now(), SAMPLE_LIMIT_MS) === 'fresh' ? freeMb.value : null;
    },
    /**
     * The last assembled snapshot, with the failure as it is now: a failure after the last reading is shown, and the
     * readings keep their own times and the old mark.
     * @returns {RuntimeSnapshot}
     */
    current() {
      let failure = currentFailure();
      if (latest) return { ...latest, sampler: { ...latest.sampler, failure } };
      return assembleSnapshot({
        sample: null,
        failure: failure ?? 'not sampled yet',
        slots: { running: [], leases: [], waiting: null, reason: failure ?? 'not sampled yet' },
        paused: { items: [], reason: failure ?? 'not sampled yet' },
        stopped: stoppedGroup(),
        operations: [],
        attribution: null,
        app: appGroup(identity(), appStatus(), now()),
        backend: backend(now()),
        at: now(),
      });
    },
    snapshotFor(scope) {
      return scopeRuntimeSnapshot(this.current(), scope);
    },
    /**
     * The block of an orchestrator turn. A snapshot that cannot be built is reported as unknown; the turn goes on.
     * @param {{kind: 'main'}|{kind: 'project', projectId: string}|{kind: 'totals'}} scope
     * @returns {string}
     */
    promptText(scope) {
      try {
        return renderRuntimeSnapshotText(this.snapshotFor(scope), now());
      } catch (error) {
        return unknownRuntimeText(reportFailure('snapshot could not be built', error));
      }
    },
    takenAt: () => latestAt,
  };
}

export const runtimeSnapshot = createRuntimeSnapshotService({
  taskOwner: taskOwnerOf,
  pausedRuns: pausedRunsOf,
  stoppedCards: stoppedCardsOf,
  backendReaders: () => backendMemoryReaders(existingStateGraph()),
});
