/**
 * StateGraph — Event-sourced state engine for Agent Portal.
 *
 * Architecture:
 * - In-memory graph (RAM) — single source of truth at runtime
 * - WAL (Write-Ahead Log) — async group commit for crash recovery
 * - Monotonic versioning — every commit gets a global sequence number
 * - Ring buffer — last N patches cached for delta sync on reconnect
 * - Snapshot compaction — periodic full dump, WAL truncation
 *
 * Designed for 10+ concurrent agent streams.
 * Node.js single-threaded event loop provides natural serialization.
 *
 * @module state-graph
 */
import { portalCycleEnabled } from './ops/isolation.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  normalizeChatGoalInput,
  normalizeChatGoalQueueDelivery,
  normalizeChatGoalQueueMessage,
  normalizeChatGoalQueueStatus,
  normalizeChatGoalStatus,
} from '../iso/chat-goals.js';
import { resolveChatCreationAgent } from '../iso/chat-orchestration.js';
import { isProcessAlive } from './ops/process.js';
import { portalStateDir } from './ops/portal-paths.js';
import { CorruptStateError, readStateJson } from '../../packages/agent-pool-mcp/src/isolation/state-file.js';
import { parseLogEntry, readLogLines, replaceLogKeepingNewerSync, writeAllAsync, writeAllSync } from './state-log.js';
import { createLoadReconciler } from './runtime-continuity/load-reconcile.js';
import { restoreTaskRecordPurges } from './proxy/task-record-purge.js';
import { conversationMessageCount, lastConversationMessage, storeChatEvent } from './chat-events/chat-event.js';
import { SessionJournal } from './chat-events/session-journal.js';
import { checksum, sessionControl } from './chat-events/session-projection.js';
import { prepareChatCommand } from './chat-events/session-command.js';
import { assertNotManagedPath } from './workspace-lifecycle/exclusion.js';
import { readScanSettings } from './workspace-lifecycle/settings.js';
import { workspaceKey } from './team-memory/project-workspace.js';
import { jsonBlocks } from './json-blocks.js';

// ── Paths ────────────────────────────────────────────────
const STATE_DIR = portalStateDir();
const SNAPSHOT_PATH = process.env.PORTAL_STATE_PATH || path.join(STATE_DIR, 'agent-portal-state.json');
const WAL_PATH = process.env.PORTAL_WAL_PATH || path.join(STATE_DIR, 'agent-portal.wal');
const OLD_CONFIG_PATH = process.env.PORTAL_CONFIG_PATH || path.join(STATE_DIR, 'agent-portal.json');
const CHATS_DIR = process.env.PORTAL_CHATS_DIR || path.join(STATE_DIR, 'agent-portal-chats');

// The backend's load reads the Agent Pool ledger and run controls of this installation's state.
function defaultLoadReconciler() {
  return createLoadReconciler({
    ledgerDir: process.env.AGENT_POOL_LEDGER_DIR || path.join(STATE_DIR, 'agent-pool-ledger'),
    runControlsDir: path.join(STATE_DIR, 'run-controls'),
  });
}


// ── Tuning ───────────────────────────────────────────────
const RING_BUFFER_SIZE = 2000;        // patches kept in memory for delta sync
const SNAPSHOT_INTERVAL = 5000;       // compact WAL every N commits
const GROUP_COMMIT_MS = 50;           // async WAL flush interval (ms)
const MAX_WS_QUEUE = 500;             // backpressure: disconnect slow clients
const CHAT_CACHE_LIMIT = 50;          // full chat files kept hot in memory
const CHAT_WRITE_RETRY_LIMIT = 5;     // attempts after a failed chat file write before flush-at-exit takes over
const CHAT_WRITE_RETRY_BASE_MS = 250;
const CHAT_WRITE_RETRY_MAX_MS = 4000;
const CHAT_MESSAGE_PAGE_LIMIT = 100;
const CHAT_MESSAGE_PAGE_LIMIT_MAX = 500;

/**
 * Default state shape — guaranteed on first boot.
 * @returns {object}
 */
function defaultState() {
  return {
    _v: 0,
    _ts: 0,
    ui: {
      activeProjectId: null,
      activeChatId: null,
      activeSection: 'dashboard',
      sidebar: { collapsed: true, width: 220, sectionConfig: null },
      preferences: { graphStyle: 'pcb', chatNavCollapsed: false },
    },
    projects: {},
    chats: {},
    goals: {},
    tasks: {},
    workflowBoards: {},
    workflowCards: {},
    workflowTransitions: {},
    workflowChecks: {},
    workflowRuns: {},
    workflowLeases: {},
    layouts: {},
    settings: {
      mcpServers: {},
      globalCli: {},
      providerModels: {},
      adapters: {},
    },
  };
}

function normalizeChatOrigin(origin) {
  if (origin === 'mcp') return 'mcp';
  if (origin === 'agent') return 'agent';
  return 'portal';
}

function metadataValue(value, fallback, defaultValue = null) {
  if (value !== undefined) return value;
  if (fallback !== undefined) return fallback;
  return defaultValue;
}

// ── Op Helpers ───────────────────────────────────────────

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Traverse path, creating intermediate objects as needed.
 * @param {object} root
 * @param {string[]} parts
 * @returns {[object, string]} parent node and final key
 */
function _traverse(root, parts) {
  let node = root;
  for (let i = 0; i < parts.length - 1; i++) {
    let key = parts[i];
    if (node[key] == null || typeof node[key] !== 'object') {
      node[key] = {};
    }
    node = node[key];
  }
  return [node, parts[parts.length - 1]];
}

/**
 * Get value at slash-delimited path.
 * @param {object} root
 * @param {string} p
 * @returns {any}
 */
function _getPath(root, p) {
  if (!p) return root;
  let parts = p.split('/');
  let node = root;
  for (let part of parts) {
    if (node == null || typeof node !== 'object') return undefined;
    node = node[part];
  }
  return node;
}

/**
 * Apply a single op to state.
 * @param {object} state
 * @param {{ op: string, path: string, value?: any }} op
 */
function _applyOp(state, op) {
  let parts = op.path.split('/');
  switch (op.op) {
    case 'set': {
      let [parent, key] = _traverse(state, parts);
      parent[key] = op.value;
      break;
    }
    case 'merge': {
      let [parent, key] = _traverse(state, parts);
      let current = parent[key];
      if (current && typeof current === 'object' && !Array.isArray(current)) {
        parent[key] = { ...current, ...op.value };
      } else {
        parent[key] = op.value;
      }
      break;
    }
    case 'delete': {
      let [parent, key] = _traverse(state, parts);
      delete parent[key];
      break;
    }
    case 'push': {
      let [parent, key] = _traverse(state, parts);
      if (!Array.isArray(parent[key])) parent[key] = [];
      parent[key].push(op.value);
      break;
    }
    default:
      console.warn(`[StateGraph] Unknown op: ${op.op}`);
  }
}


// ═════════════════════════════════════════════════════════
//  StateGraph Engine
// ═════════════════════════════════════════════════════════

/** Versioned state graph with JSON Patch commit log and snapshot support. */
export class StateGraph extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {string} [opts.snapshotPath]
   * @param {string} [opts.walPath]
   * @param {string} [opts.chatsDir]
   * @param {number} [opts.chatCacheLimit]
   * @param {(taskId: string, task: object) => {task: object, outcome: string}} [opts.reconcileRunningTask] decides at
   *   load what a task left running became (runtime-continuity/load-reconcile.js); without it every such task is lost
   */
  constructor(opts = {}) {
    super();
    this._snapshotPath = opts.snapshotPath || SNAPSHOT_PATH;
    this._walPath = opts.walPath || WAL_PATH;
    this._chatsDir = opts.chatsDir || CHATS_DIR;
    this._oldConfigPath = opts.oldConfigPath || OLD_CONFIG_PATH;
    this._reconcileRunningTask = typeof opts.reconcileRunningTask === 'function' ? opts.reconcileRunningTask : null;
    /** @type {Array<{taskId: string, outcome: string}>} what load decided for each task left running */
    this._loadOutcomes = [];
    this._state = defaultState();
    this._version = 0;
    this._notifications = [];

    // ── Ring Buffer for delta sync ──
    /** @type {Array<{ v: number, ts: number, source: string, ops: object[] }>} */
    this._ring = [];
    this._ringStart = 0; // oldest version in ring

    // ── Async WAL Group Commit ──
    // lines pending disk write
    /** @type {Array<string>} */
    this._walQueue = [];
    this._walTimer = null;
    this._walFlushing = false;
    /** @type {Promise<void> | null} the append of the _flushWal in flight, awaited before the log is replaced */
    this._walAppend = null;
    this._chatCache = new Map();
    this._chatCacheLimit = Number.isFinite(opts.chatCacheLimit) ? Math.max(0, Math.floor(opts.chatCacheLimit)) : CHAT_CACHE_LIMIT;
    // chatId -> key -> small value read from that chat, kept until the chat is written or deleted
    this._chatFacts = new Map();
    this._chatFileQueue = Promise.resolve();
    this._dirtyChats = new Set();
    this._deletedChats = new Set();
    // Write order of the newest state of each chat; the clock never restarts, so an old write never matches a new one.
    this._chatWriteSeq = new Map();
    this._chatWriteClock = 0;
    // Chats with one write waiting in the serial queue. Holds only ids: the state is read when the write starts.
    this._chatWriteWaiting = new Set();
    // At most one in-flight write per chat; stale once a flush, delete or reset made its content obsolete.
    this._chatWriteInFlight = new Map();
    this._chatWriteRetries = new Map();
    this._sessionFiles = new SessionJournal(this._chatsDir, {
      cacheLimit: this._chatCacheLimit,
      guard: () => !this._ownershipLost && this._ownsSnapshot(),
    });
    this._journal = portalCycleEnabled() ? this._sessionFiles : null;

    // ── Snapshot compaction tracking ──
    this._commitsSinceSnapshot = 0;
    this._snapshotVersion = 0;
    // Counts every published snapshot, sync or async: an async compaction that started before a sync one
    // publishes nothing (its snapshot is older).
    this._snapshotsPublished = 0;
    this._compacting = false;

    // ── Single-writer ownership guard (opt-in) ──
    // When two long-lived backends point at the same snapshot, both rewrite + compact it from their own
    // in-memory state, clobbering each other and dropping the other's un-snapshotted commits. The guard
    // makes the NEWEST instance the owner (claims on load); a superseded instance refuses to write and
    // self-exits. Identity is a per-instance token; the recorded `pid` is only a liveness signal for a
    // DIFFERENT owner. `instancePid`/`isPidAlive` are injectable so a test can simulate two distinct live
    // processes inside one OS process (production uses the real pid + isProcessAlive).
    this._ownershipGuard = opts.ownershipGuard === true;
    this._ownerToken = opts.instanceToken || crypto.randomBytes(8).toString('hex');
    this._ownerPid = Number.isInteger(opts.instancePid) ? opts.instancePid : process.pid;
    this._isPidAlive = typeof opts.isPidAlive === 'function' ? opts.isPidAlive : isProcessAlive;
    this._ownerPath = this._snapshotPath + '.owner';
    this._ownershipLostEmitted = false;
    this._ownershipLost = false;   // in-memory short-circuit for the write hot path (set on detection)
    this._ownerHeartbeat = null;
    // Per-writer monotonic fence: every WAL record this instance emits is stamped with the owner token
    // and a strictly increasing fence. The global version can collide across concurrent writers; the
    // (token, fence) pair identifies the producing writer and gives replay a deterministic tie-break.
    this._writerFence = 0;
  }

  // ── Single-writer ownership ────────────────────────────

  // Stamp this instance as the snapshot owner (atomic tmp+rename). The newest claimant wins; an older
  // instance detects the change and steps down. A failed claim is LOGGED (not swallowed) — but it still
  // leaves us fail-open, because _ownsSnapshot reclaims a record carrying our own pid (see below).
  _claimOwnership() {
    if (!this._ownershipGuard) return;
    try {
      let rec = JSON.stringify({ pid: this._ownerPid, token: this._ownerToken, startedAt: Date.now() });
      let tmp = `${this._ownerPath}.${this._ownerToken}.tmp`;
      fs.writeFileSync(tmp, rec);
      fs.renameSync(tmp, this._ownerPath);
    } catch (err) {
      console.error('[StateGraph] Failed to claim snapshot ownership:', err.message);
    }
  }

  // May this instance write/compact the snapshot? Fail-open by design: a record is only honored as a
  // blocking owner when it carries a DIFFERENT token AND a DIFFERENT, still-alive pid. A missing/
  // unreadable/dead owner — OR a foreign-token record bearing OUR OWN pid (a stale self-record from a
  // failed re-claim) — is reclaimed and we proceed, so the legitimate single backend never fail-closes.
  _ownsSnapshot() {
    if (!this._ownershipGuard) return true;
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(this._ownerPath, 'utf8')); } catch { rec = null; }
    if (!rec || !rec.token) { this._claimOwnership(); return true; }
    if (rec.token === this._ownerToken) return true;
    if (rec.pid !== this._ownerPid && this._isPidAlive(rec.pid)) return false; // a different live owner
    this._claimOwnership();
    return true;
  }

  _signalOwnershipLost() {
    this._ownershipLost = true; // short-circuits the write hot path immediately (cheap, in-memory)
    if (this._ownershipLostEmitted) return;
    this._ownershipLostEmitted = true;
    if (this._ownerHeartbeat) { clearInterval(this._ownerHeartbeat); this._ownerHeartbeat = null; }
    try { this.emit('ownership-lost', { ownerPath: this._ownerPath }); } catch { /* listener error */ }
  }

  // Idle superseded instances write no snapshot, so they would never notice the takeover; a light
  // unref'd heartbeat lets them step down promptly (and bounds the multi-writer window for the WAL hot
  // path, which short-circuits on the `_ownershipLost` flag this sets).
  _startOwnershipHeartbeat() {
    if (!this._ownershipGuard || this._ownerHeartbeat) return;
    this._ownerHeartbeat = setInterval(() => {
      if (!this._ownsSnapshot()) this._signalOwnershipLost();
    }, 2000);
    if (this._ownerHeartbeat.unref) this._ownerHeartbeat.unref();
  }

  // ── Public Read API ────────────────────────────────────

  // Current monotonic version.
  get version() { return this._version; }
  // What the last load decided for each task the previous lifecycle left running.
  get loadOutcomes() { return this._loadOutcomes; }
  get snapshotPath() { return this._snapshotPath; }

  /**
   * Read value at path.
   * @param {string} p — slash-delimited, e.g. 'ui/activeProjectId'
   * @returns {any}
   */
  get(p) {
    return _getPath(this._state, p);
  }

  /**
   * Full state snapshot (deep clone) with version.
   * @returns {{ state: object, v: number }}
   */
  getSnapshot() {
    return {
      state: JSON.parse(JSON.stringify(this._state)),
      v: this._version,
    };
  }

  /**
   * Shallow view of the state without the given root keys, with the version.
   * The values are live objects of the store: serialize the view in the same
   * synchronous step, never change or keep it.
   * @param {Iterable<string>} roots
   * @returns {{ state: object, v: number }}
   */
  viewWithout(roots) {
    let excluded = new Set(roots);
    let state = {};
    for (let key of Object.keys(this._state)) {
      if (!excluded.has(key)) state[key] = this._state[key];
    }
    return { state, v: this._version };
  }

  /**
   * Get patches since version N for delta sync.
   * Returns null if version is too old (caller should request full snapshot).
   * @param {number} sinceVersion
   * @returns {Array<{ v: number, ops: object[] }> | null}
   */
  getPatches(sinceVersion) {
    if (sinceVersion >= this._version) return [];
    if (this._ring.length === 0) return null;

    let oldest = this._ring[0].v;
    if (sinceVersion < oldest - 1) return null; // too old, need full snapshot

    let patches = [];
    for (let entry of this._ring) {
      if (entry.v > sinceVersion) {
        patches.push({ v: entry.v, ops: entry.ops });
      }
    }
    return patches;
  }

  // ── Public Write API ───────────────────────────────────

  /**
   * Commit a batch of operations atomically.
   * This is the ONLY way to mutate state.
   *
   * @param {Array<{ op: string, path: string, value?: any }>} ops
   * @param {string} [source='unknown'] — who made this mutation (for audit)
   * @param {{ durable?: boolean }} [opts] — when `durable`, the WAL entry is
   *        written synchronously with an fsync barrier before this call
   *        returns (durable-before-side-effect; e.g. admission before a spawn).
   *        Throws if the durable write fails, so the caller never proceeds on
   *        a commit that is not on stable storage.
   * @returns {number} assigned version number
   */
  commit(ops, source = 'unknown', opts = {}) {
    if (!Array.isArray(ops) || ops.length === 0) return this._version;

    // Validate ops
    for (let op of ops) {
      if (!op.path || typeof op.path !== 'string') {
        throw new Error(`Invalid op: missing path`);
      }
      if (!op.op || typeof op.op !== 'string') {
        throw new Error(`Invalid op: missing op type`);
      }
      // Block mutations to internal fields
      if (op.path === '_v' || op.path === '_ts') {
        throw new Error(`Cannot mutate internal field: ${op.path}`);
      }
    }

    // 1. Increment version
    this._version++;
    let ts = Date.now();

    // 2. Apply to in-memory state (atomic — all ops or none)
    for (let op of ops) {
      _applyOp(this._state, op);
    }
    this._state._v = this._version;
    this._state._ts = ts;

    // 3. Create WAL entry, stamped with the writer identity (owner token) and a per-writer
    //    monotonic fence so a record's producing writer is recoverable even when two concurrent
    //    writers collide on the global version.
    let entry = { v: this._version, ts, source, ops, writer: this._ownerToken, fence: ++this._writerFence };

    // 4. Push to ring buffer (delta sync cache)
    this._ring.push(entry);
    while (this._ring.length > RING_BUFFER_SIZE) {
      this._ring.shift();
    }

    // 5. Persist the WAL entry — async group-commit by default, or a
    //    synchronous fsync barrier when the caller needs durability before a
    //    side effect (admission must be on stable storage before delegating).
    this._walQueue.push(JSON.stringify(entry));
    if (opts.durable) {
      this._flushWalDurable();
    } else {
      this._scheduleWalFlush();
    }

    // 6. Track for snapshot compaction
    this._commitsSinceSnapshot++;
    if (this._commitsSinceSnapshot >= SNAPSHOT_INTERVAL) {
      this._writeSnapshot();
    }

    // A projection may commit while another listener still awaits this batch.
    // Drain in version order, including events appended during iteration.
    this._notifications.push({ v: entry.v, ops, source });
    if (this._notifications.length === 1) {
      try {
        for (let change of this._notifications) this.emit('commit', change);
      } finally {
        this._notifications.length = 0;
      }
    }
    return entry.v;
  }

  /**
   * Compare-and-set commit. Reads the monotonic epoch at `epochPath`; if it
   * equals `expectedEpoch`, applies `ops` AND bumps the epoch by one in the
   * SAME synchronous frame — Node's single thread makes the read→check→apply
   * atomic, there is no await between them. On mismatch nothing is written.
   *
   * With `{ durable: true }` the CAS and the fsync barrier fuse into one
   * indivisible step: the epoch bump and the durable WAL write land in a single
   * commit, never two. This is the epoch-fence for admission writes
   * (workflow scheduler v5 AD-2/AD-14): a stale-epoch holder writes nothing.
   *
   * @param {string} epochPath — slash path to the monotonic epoch counter
   * @param {number} expectedEpoch — the epoch the caller observed
   * @param {Array<{ op: string, path: string, value?: any }>} [ops]
   * @param {string} [source]
   * @param {{ durable?: boolean }} [opts]
   * @returns {{ ok: boolean, conflict: boolean, currentEpoch: number, version: number, epoch?: number }}
   */
  commitCAS(epochPath, expectedEpoch, ops = [], source = 'unknown', opts = {}) {
    if (!epochPath || typeof epochPath !== 'string') {
      throw new Error('commitCAS: missing epochPath');
    }
    let raw = _getPath(this._state, epochPath);
    let currentEpoch = (raw === undefined || raw === null) ? 0 : raw;
    if (currentEpoch !== expectedEpoch) {
      return { ok: false, conflict: true, currentEpoch, version: this._version };
    }
    let nextEpoch = currentEpoch + 1;
    let allOps = [...ops, { op: 'set', path: epochPath, value: nextEpoch }];
    let version = this.commit(allOps, source, opts);
    return { ok: true, conflict: false, currentEpoch, epoch: nextEpoch, version };
  }

  // ── Convenience write helpers ──────────────────────────

  /**
   * Shorthand for single set operation.
   * @param {string} p
   * @param {any} value
   * @param {string} [source]
   * @returns {number}
   */
  set(p, value, source) {
    return this.commit([{ op: 'set', path: p, value }], source);
  }

  /**
   * Shorthand for single merge operation.
   * @param {string} p
   * @param {object} value
   * @param {string} [source]
   * @returns {number}
   */
  merge(p, value, source) {
    return this.commit([{ op: 'merge', path: p, value }], source);
  }

  /**
   * Shorthand for single delete operation.
   * @param {string} p
   * @param {string} [source]
   * @returns {number}
   */
  del(p, source) {
    return this.commit([{ op: 'delete', path: p }], source);
  }

  // ── Persistence: Load ──────────────────────────────────

  // Load state from snapshot + replay WAL.
  // Call once on startup.
  load() {
    let dir = path.dirname(this._snapshotPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // Claim snapshot ownership up front so any older instance steps down while we read the latest
    // state, then load from that fresh snapshot+WAL — the newest writer always has the freshest base.
    this._claimOwnership();
    this._sessionFiles.recover();

    let snapshotLoaded = false;

    // 1. Load the snapshot. A damaged one throws (CorruptStateError) and stays as it is: starting from the
    //    default state would write it over at the next compaction.
    let snapshot = readStateJson(this._snapshotPath, {
      empty: () => null,
      label: 'Portal state snapshot',
    });
    if (snapshot) {
      this._state = this._deepMerge(defaultState(), snapshot);
      this._version = snapshot._v || 0;
      this._snapshotVersion = this._version;
      snapshotLoaded = true;
    }

    // 2. Replay WAL entries — version-sorted, so replay is order-independent.
    //    Durable and group-commit appends share the WAL in any physical order;
    //    replay sorts by version and skips only damaged lines.
    // The log is read in fixed-size pieces and only entries newer than the snapshot are kept. An unreadable
    // log throws before anything is applied: starting from the snapshot alone would lose the newer commits.
    // Sort by global version, then by the per-writer fence so colliding same-version records from
    // concurrent writers replay in a deterministic order (lowest fence wins, the rest are dropped
    // by the `entry.v > this._version` guard below).
    let entries = this._readNewerWalEntries();
    entries.sort((a, b) => a.v - b.v || (a.fence || 0) - (b.fence || 0));
    let applied = [];
    let writerCollisions = 0;
    let prevEntry = null;
    for (let entry of entries) {
      // Same-version records are adjacent after the sort; differing writer stamps on the same
      // version are the multi-writer signature the stamp exists to surface.
      if (prevEntry && prevEntry.v === entry.v && entry.writer && prevEntry.writer
          && entry.writer !== prevEntry.writer) {
        writerCollisions++;
      }
      prevEntry = entry;
      if (entry.v > this._version) {
        try {
          for (let op of entry.ops) _applyOp(this._state, op);
        } catch (err) {
          console.error(`[StateGraph] WAL entry v${entry.v} failed to apply and was skipped: ${err.message}`);
          continue;
        }
        this._version = entry.v;
        this._state._v = entry.v;
        this._state._ts = entry.ts;
        applied.push(entry);
      }
    }
    entries = null;
    this._ring = applied.slice(-RING_BUFFER_SIZE);
    if (writerCollisions > 0) {
      console.warn(`[StateGraph] WAL replay: dropped ${writerCollisions} version-colliding record(s) from a superseded concurrent writer.`);
    }

    // 3. Migrate from old config if no snapshot exists
    if (!snapshotLoaded && this._version === 0 && fs.existsSync(this._oldConfigPath)) {
      this._migrateFromOldConfig();
      this._writeSnapshotSync();
    }

    // Trim ring buffer
    while (this._ring.length > RING_BUFFER_SIZE) this._ring.shift();

    restoreTaskRecordPurges(this);

    // 4. Tasks a previous server lifecycle left running: a finished result, a live agent or a reached safe
    //    checkpoint keeps the run (load-reconcile.js); the rest are marked 'lost'.
    let tasks = this._state.tasks || {};
    let cleaned = 0;
    this._loadOutcomes = [];
    for (let [id, task] of Object.entries(tasks)) {
      if (task && task.status === 'running') {
        let decided = this._reconcileRunningTask?.(id, task) ?? null;
        this._loadOutcomes.push({ taskId: id, outcome: decided?.outcome ?? 'lost' });
        if (decided && decided.outcome !== 'lost') {
          tasks[id] = decided.task;
          cleaned++;
          continue;
        }
        if (this._journal && (!decided || Object.values(this._state.chats ?? {}).some(chat => chat.pendingTaskId === id))) {
          tasks[id] = { ...task, status: 'unknown-provider-down' };
          this._loadOutcomes.at(-1).outcome = 'unknown-provider-down';
          continue;
        }
        tasks[id] = decided?.task ?? { ...task, status: 'lost', error: 'Server restarted', completedAt: Date.now() };
        cleaned++;

        // Clear the pending task from its chat
        let chats = this._state.chats || {};
        for (let [chatId, chat] of Object.entries(chats)) {
          if (chat.pendingTaskId === id) {
            chat.pendingTaskId = null;
            chat.lastTaskStatus = 'error';
            // Update the FULL chat file (not just metadata — that would erase messages)
            let chatFile = path.join(this._chatsDir, `${chatId}.json`);
            if (fs.existsSync(chatFile)) {
              try {
                let fullChat = JSON.parse(fs.readFileSync(chatFile, 'utf8'));
                fullChat.pendingTaskId = null;
                fullChat.lastTaskStatus = 'error';
                this._queueChatWrite(chatId, fullChat);
              } catch (e) { console.warn(`[StateGraph] Failed to update chat file ${chatId}:`, e.message); }
            }
          }
        }
      }
    }
    if (cleaned > 0) {
      this._version++;
      this._state._v = this._version;
    }

    // Step down promptly if a newer instance later takes over (idle instances write no snapshot).
    this._startOwnershipHeartbeat();
  }

  // ── Persistence: WAL (Async Group Commit) ──────────────

  // Schedule async WAL flush (group commit).
  _scheduleWalFlush() {
    if (this._walTimer || this._walFlushing) return;
    this._walTimer = setTimeout(() => this._flushWal(), GROUP_COMMIT_MS);
    this._walTimer.unref(); // Don't keep process alive for WAL flush
  }

  // Reads the log in pieces and keeps the entries newer than the loaded snapshot. Throws CorruptStateError
  // when the log exists but cannot be read; a missing log is an empty one.
  _readNewerWalEntries() {
    let entries = [];
    try {
      for (let bytes of readLogLines(this._walPath)) {
        let entry = parseLogEntry(bytes);
        if (entry && entry.v > this._version) entries.push(entry);
      }
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw new CorruptStateError(this._walPath, 'Portal state log', `unreadable: ${err.code ?? err.message}`);
    }
    return entries;
  }

  // Text for an append. Every batch starts on a new line, so a partial line left by a failed append, or the bytes
  // of an append still in flight, stay one damaged line and never glue onto the first entry of this batch.
  // Blank lines are skipped on replay and compaction.
  _walText(batch) {
    return '\n' + batch.join('\n') + '\n';
  }

  // Flush pending WAL entries to disk (async).
  async _flushWal() {
    this._walTimer = null;
    // A superseded instance must never append to the shared WAL — its abandoned commits would collide
    // on version with the live owner's and drop one on replay. Drop the queue; this instance is exiting.
    if (this._ownershipLost) { this._walQueue = []; return; }
    if (this._walQueue.length === 0 || this._walFlushing) return;
    // Re-read ownership from disk immediately before the append. The cached _ownershipLost flag only
    // refreshes on the ~2s heartbeat; a freshly superseded instance must not slip a version-colliding
    // append onto the shared WAL inside that window.
    if (!this._ownsSnapshot()) { this._signalOwnershipLost(); this._walQueue = []; return; }

    this._walFlushing = true;
    try {
      this._walAppend = this._appendWalAsync(this._walQueue.splice(0));
      await this._walAppend;
    } finally {
      this._walFlushing = false;
      // If more entries arrived during flush, schedule again
      if (this._walQueue.length > 0) this._scheduleWalFlush();
    }
  }

  // Appends one batch in a single write, without rejecting. A short write is a failure: the batch goes back to
  // the front of the queue and the next append starts a new line, because the written part may be a partial line.
  // `fsync` makes the bytes durable before the caller goes on (the compaction flush).
  async _appendWalAsync(batch, { fsync = false } = {}) {
    let data = Buffer.from(this._walText(batch));
    try {
      await fsp.mkdir(path.dirname(this._walPath), { recursive: true }).catch(() => {});
      let fh = await fsp.open(this._walPath, 'a');
      try {
        let { bytesWritten } = await fh.write(data, 0, data.length);
        if (bytesWritten !== data.length) {
          throw new Error(`short write: ${bytesWritten} of ${data.length} bytes`);
        }
        if (fsync) await fh.sync();
      } finally {
        await fh.close();
      }
    } catch (err) {
      console.error('[StateGraph] WAL write failed:', err.message);
      this._walQueue.unshift(...batch);
    }
  }

  // Waits until no _flushWal append is in flight. Called only where nothing else is awaited before the
  // log is replaced, so no append can start between this check and the replacement.
  async _waitWalAppends() {
    while (this._walFlushing) await this._walAppend;
  }

  // Synchronously flush pending WAL entries with an fsync barrier, so a hard crash cannot lose a durable
  // commit once this returns. It may land between async appends: every batch starts with a newline (see
  // _walText), so an entry is never glued to a partial line left by an earlier failed write.
  _flushWalDurable() {
    if (this._walTimer) {
      clearTimeout(this._walTimer);
      this._walTimer = null;
    }
    // Superseded instance: never write the shared WAL (see _flushWal). The instance is exiting, so the
    // durable-before-side-effect guarantee is moot — a superseded writer must not perform the side effect.
    if (this._ownershipLost) { this._walQueue = []; return; }
    if (this._walQueue.length === 0) return;
    // Fresh on-disk ownership re-check before a durable append, closing the same heartbeat-sized window
    // as _flushWal: a writer that just lost ownership must not fsync a version-colliding record.
    if (!this._ownsSnapshot()) { this._signalOwnershipLost(); this._walQueue = []; return; }
    try {
      this._appendWalSync(this._walQueue.splice(0));
    } catch (err) {
      // Surface: a durable commit must never report success when the bytes are not on disk.
      throw new Error(`Durable WAL write failed: ${err.message}`);
    }
  }

  // Appends one batch with an fsync barrier. On failure the batch goes back to the front of the queue and
  // the error is rethrown. The batch starts with a newline (see _walText), as every append does.
  _appendWalSync(batch) {
    let text = this._walText(batch);
    let dir = path.dirname(this._walPath);
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      let existedBefore = fs.existsSync(this._walPath);
      let fd = fs.openSync(this._walPath, 'a');
      try {
        writeAllSync(fd, Buffer.from(text));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // On first creation the WAL's directory entry must also be durable, or a
      // crash can lose the whole file (fsync(fd) persists data + inode, not the
      // parent-directory link).
      if (!existedBefore) this._fsyncDir(dir);
    } catch (err) {
      this._walQueue.unshift(...batch);
      throw err;
    }
  }

  // Best-effort fsync of a directory entry (local filesystems only; directory
  // fsync is unsupported on some platforms/filesystems).
  _fsyncDir(dir) {
    let dfd;
    try {
      dfd = fs.openSync(dir, 'r');
      fs.fsyncSync(dfd);
    } catch { /* best-effort: not all platforms allow directory fsync */ }
    finally {
      if (dfd !== undefined) { try { fs.closeSync(dfd); } catch { /* ignore */ } }
    }
  }

  // ── Persistence: Snapshot Compaction ────────────────────

  // Async snapshot write + WAL compaction, power-failure durable. Called fire-and-forget from commit(), so
  // it never rejects. Order: the snapshot is fsynced in a private tmp file; then, with no append of the WAL in
  // flight, the snapshot is published and its directory entry fsynced; ownership is checked again, and only
  // then is the WAL replaced by the lines newer than the snapshot. A commit that lands in the WAL during the
  // async writes is kept. A superseded instance leaves the log as it is.
  async _writeSnapshot() {
    // Single-writer guard: a superseded instance must NOT rewrite/compact the shared snapshot — that
    // is the multi-backend clobber that drops the live owner's un-snapshotted commits.
    if (!this._ownsSnapshot()) { this._signalOwnershipLost(); return; }
    if (this._compacting) return;
    this._compacting = true;
    this._commitsSinceSnapshot = 0;
    let dir = path.dirname(this._snapshotPath);
    let tmpPath = this._snapshotPath + '.compact.tmp';
    try {
      let v = this._version;
      let published = this._snapshotsPublished;
      let blocks = [...jsonBlocks(this._state)];
      await fsp.mkdir(dir, { recursive: true }).catch(() => {});

      // 1. Flush pending WAL entries so nothing committed since the last flush is lost before the log is replaced.
      if (this._walQueue.length > 0) await this._appendWalAsync(this._walQueue.splice(0), { fsync: true });

      // 2. Write the snapshot to a private tmp file and fsync it before anything can publish it.
      let sfh = await fsp.open(tmpPath, 'w');
      try {
        while (blocks.length) await writeAllAsync(sfh, blocks.shift());
        await sfh.sync();
      } finally { await sfh.close(); }

      // 3. Let every in-flight append finish. Nothing is awaited after this point before the log is replaced.
      await this._waitWalAppends();

      // Re-check ownership and the publication count in the same synchronous step as the rename: a newer
      // instance or a sync snapshot that published meanwhile makes this (older) snapshot obsolete.
      if (!this._ownsSnapshot()) {
        this._signalOwnershipLost();
        await fsp.unlink(tmpPath).catch(() => {});
        return;
      }
      if (published !== this._snapshotsPublished) {
        await fsp.unlink(tmpPath).catch(() => {});
        return;
      }

      // 4. Publish the snapshot and make its directory entry durable, then replace the log in the same step.
      fs.renameSync(tmpPath, this._snapshotPath);
      this._snapshotsPublished++;
      this._fsyncDir(dir);
      if (!this._ownsSnapshot()) { this._signalOwnershipLost(); return; }
      if (replaceLogKeepingNewerSync(this._walPath, v, () => this._ownsSnapshot()) === 'superseded') {
        this._signalOwnershipLost();
        return;
      }
      this._fsyncDir(path.dirname(this._walPath));
      this._snapshotVersion = v;
    } catch (err) {
      console.error('[StateGraph] Snapshot write failed:', err.message);
      await fsp.unlink(tmpPath).catch(() => {});
    } finally {
      this._compacting = false;
    }
  }

  // Synchronous snapshot write (for process exit) with fsync barriers.
  _writeSnapshotSync() {
    // Same single-writer guard as the async path: a superseded instance exiting must not clobber the
    // owner's snapshot on its way out.
    if (!this._ownsSnapshot()) { this._signalOwnershipLost(); return; }
    try {
      let snapDir = path.dirname(this._snapshotPath);
      fs.mkdirSync(snapDir, { recursive: true });
      fs.mkdirSync(path.dirname(this._walPath), { recursive: true });
      // Flush pending WAL synchronously with an fsync barrier.
      if (this._walQueue.length > 0) this._appendWalSync(this._walQueue.splice(0));

      // Write the snapshot durably: tmp + fsync, atomic rename, fsync dir.
      let tmpPath = this._snapshotPath + '.tmp';
      let sfd = fs.openSync(tmpPath, 'w');
      try {
        for (let block of jsonBlocks(this._state)) writeAllSync(sfd, block);
        fs.fsyncSync(sfd);
      } finally { fs.closeSync(sfd); }
      fs.renameSync(tmpPath, this._snapshotPath);
      this._snapshotsPublished++;
      this._fsyncDir(snapDir);
      // The snapshot holds every commit so far, so the log is emptied in place. An append of the async path
      // that lands after this holds only commits already in the snapshot, so it is harmless.
      fs.writeFileSync(this._walPath, '');
      this._snapshotVersion = this._version;
      this._commitsSinceSnapshot = 0;
    } catch (err) {
      console.error('[StateGraph] Sync snapshot failed:', err.message);
    }
    this._flushChatFilesSync();
  }

  // Flush all pending writes and snapshot. Call on process exit.
  flush() {
    if (this._walTimer) {
      clearTimeout(this._walTimer);
      this._walTimer = null;
    }
    this._writeSnapshotSync();
  }

  // Resolves once every due chat write has been attempted. A failed write leaves its chat due for a retry or the
  // flush at exit, so this never waits for a retry.
  async flushChatWrites() {
    for (let chatId of this._dirtyChats) this._scheduleChatWrite(chatId);
    await this._chatFileQueue;
  }

  /**
   * Chats whose newest state is not on disk yet: waiting, being written, or due after a failed write.
   * @returns {number}
   */
  chatWritesPending() {
    return this._dirtyChats.size;
  }

  /**
   * Reset to a fresh-install baseline. Clears every runtime/cache collection
   * (workflow boards/cards/transitions/checks/runs/leases + scheduler queue and
   * admission state, chats, goals, tasks, projects, layouts, ui) and the on-disk
   * chat files, then persists synchronously. User `settings` are preserved by
   * default; the schema-migration marker and version counters are always kept.
   * The default workflow board is NOT pre-seeded here — the board read path
   * (workflow-board-service `ensureBoard`) re-creates the empty default on next
   * access, so the board reappears clean.
   * @param {{ keepSettings?: boolean }} [opts]
   * @returns {{ clearedCollections: number, clearedChatFiles: number }}
   */
  resetToFreshInstall({ keepSettings = true } = {}) {
    let def = defaultState();
    let keep = new Set(['_v', '_ts', 'workflowSchema']);
    if (keepSettings) keep.add('settings');

    let ops = [];
    // Reset every documented collection to its default shape.
    for (let key of Object.keys(def)) {
      if (keep.has(key)) continue;
      ops.push({ op: 'set', path: key, value: def[key] });
    }
    // Drop any lazily-created top-level runtime keys absent from the default
    // shape (e.g. workflow scheduler queue/admission state) so nothing survives.
    for (let key of Object.keys(this._state)) {
      if (key in def || keep.has(key)) continue;
      ops.push({ op: 'delete', path: key });
    }
    this.commit(ops, 'reset-fresh-install', { durable: true });

    // Wipe persisted chat files (whole dir, orphans included) + in-memory cache.
    let clearedChatFiles = this._clearAllChatFiles();
    this._chatCache.clear();
    this._chatFacts.clear();
    this._dirtyChats.clear();
    this._deletedChats.clear();
    this._chatWriteSeq.clear();
    for (let flight of this._chatWriteInFlight.values()) flight.stale = true;

    this.flush();
    this.emit('reset', { version: this._version });
    return { clearedCollections: ops.length, clearedChatFiles };
  }

  // Synchronously remove every persisted chat file. Best-effort per file.
  _clearAllChatFiles() {
    try {
      if (!fs.existsSync(this._chatsDir)) return 0;
      this._sessionFiles.requireWriter();
      this._sessionFiles.cache.clear();
      fs.rmSync(this._sessionFiles.root, { recursive: true, force: true });
      let files = fs.readdirSync(this._chatsDir).filter((f) => f.endsWith('.json'));
      for (let f of files) {
        try { fs.unlinkSync(path.join(this._chatsDir, f)); } catch { /* best effort */ }
      }
      return files.length;
    } catch (err) {
      console.warn('[StateGraph] Failed to clear chat files:', err.message);
      return 0;
    }
  }

  // ── Migration ──────────────────────────────────────────

  // Migrate from old config-store format.
  _migrateFromOldConfig() {
    try {
      let old = JSON.parse(fs.readFileSync(this._oldConfigPath, 'utf8'));
      let ops = [];

      // A selected desktop config stays external. Its connection and CLI settings can contain credentials.
      let externalSettings = process.env.PORTAL_CONFIG_REQUIRED === '1';
      if (!externalSettings) {
        for (let key of ['mcpServers', 'globalCli', 'providerModels', 'adapters']) {
          if (old[key]) ops.push({ op: 'set', path: `settings/${key}`, value: old[key] });
        }
      }

      // Projects
      let projects = old.projects || [];
      let activeIds = old.activeProjectIds || [];
      for (let proj of projects) {
        ops.push({ op: 'set', path: `projects/${proj.id}`, value: {
          name: proj.name,
          path: proj.path,
          color: proj.color || null,
          lastOpened: proj.lastOpened || Date.now(),
          open: activeIds.includes(proj.id),
          cli: externalSettings ? null : proj.cli || null,
        }});
      }

      // UI
      if (activeIds[0]) {
        ops.push({ op: 'set', path: 'ui/activeProjectId', value: activeIds[0] });
      }

      // Chats (metadata only)
      if (fs.existsSync(this._chatsDir)) {
        let files = fs.readdirSync(this._chatsDir).filter(f => f.endsWith('.json'));
        for (let f of files) {
          try {
            let data = JSON.parse(fs.readFileSync(path.join(this._chatsDir, f), 'utf8'));
            ops.push({ op: 'set', path: `chats/${data.id}`, value: {
              name: data.name || 'Untitled',
              projectId: data.projectId || null,
              parentChatId: data.parentChatId || null,
              adapter: data.adapter || 'pool',
              agent: data.agent || data.agent_slug || null,
              provider: data.provider || null,
              model: data.model || null,
              approval_mode: data.approval_mode || null,
              resource_group: data.resource_group || null,
              chatType: data.chatType || null,
              agentIcon: data.agentIcon || null,
              agentColor: data.agentColor || null,
              origin: normalizeChatOrigin(data.origin),
              messageCount: conversationMessageCount(data.messages),
              lastMessage: (lastConversationMessage(data.messages)?.text || '').slice(0, 80),
              updatedAt: data.updatedAt || 0,
              createdAt: data.createdAt || 0,
              pendingTaskId: data.pendingTaskId || null,
              activeGoalId: data.activeGoalId || null,
              goalIntentActive: Boolean(data.goalIntentActive),
              goalQueueMode: data.goalQueueMode || null,
            }});
          } catch { /* skip */ }
        }
      }

      if (ops.length > 0) {
        this.commit(ops, 'migration');
      }
    } catch (err) {
      console.error('[StateGraph] Migration failed:', err.message);
    }
  }

  // ── Helpers ────────────────────────────────────────────

  _cloneChat(chat) {
    return cloneValue(chat);
  }

  // Copy-on-write for a writer: a new top-level chat with its own messages array. The stored chat and the messages
  // it holds are shared, so a writer must replace a message, never change one in place.
  _chatUpdate(chatId) {
    let stored = this.readWorkingChat(chatId);
    if (!stored) return null;
    return { ...stored, messages: Array.isArray(stored.messages) ? [...stored.messages] : [] };
  }

  _chatMetadata(chat = {}, fallback = {}) {
    let messages = Array.isArray(chat.messages) ? chat.messages : [];
    let lastText = lastConversationMessage(messages);
    let lastMessage = lastText
      ? String(lastText.text || '').slice(0, 80)
      : fallback.lastMessage || '';
    return {
      name: chat.name ?? fallback.name ?? 'Untitled',
      projectId: metadataValue(chat.projectId, fallback.projectId),
      parentChatId: metadataValue(chat.parentChatId, fallback.parentChatId),
      workItemKey: chat.workItemKey ?? fallback.workItemKey ?? null,
      archivedAt: fallback.archivedAt ?? null,
      archiveReason: fallback.archiveReason ?? null,
      consultationScope: fallback.consultationScope ?? null,
      consultationGrant: fallback.consultationGrant ?? null,
      adapter: metadataValue(chat.adapter, fallback.adapter, 'pool'),
      agent: chat.agent || chat.agent_slug || fallback.agent || null,
      provider: metadataValue(chat.provider, fallback.provider),
      model: metadataValue(chat.model, fallback.model),
      reasoningEffort: metadataValue(chat.reasoningEffort, fallback.reasoningEffort),
      serviceTier: metadataValue(chat.serviceTier, fallback.serviceTier),
      approval_mode: metadataValue(chat.approval_mode, fallback.approval_mode),
      resource_group: metadataValue(chat.resource_group, fallback.resource_group),
      chatType: metadataValue(chat.chatType, fallback.chatType),
      agentIcon: metadataValue(chat.agentIcon, fallback.agentIcon),
      agentColor: metadataValue(chat.agentColor, fallback.agentColor),
      origin: normalizeChatOrigin(chat.origin ?? fallback.origin),
      messageCount: messages.length ? conversationMessageCount(messages) : fallback.messageCount || 0,
      lastMessage,
      updatedAt: chat.updatedAt ?? fallback.updatedAt ?? 0,
      createdAt: chat.createdAt ?? fallback.createdAt ?? 0,
      pendingTaskId: metadataValue(chat.pendingTaskId, fallback.pendingTaskId),
      activeGoalId: metadataValue(chat.activeGoalId, fallback.activeGoalId),
      goalIntentActive: Boolean(metadataValue(chat.goalIntentActive, fallback.goalIntentActive, false)),
      goalQueueMode: metadataValue(chat.goalQueueMode, fallback.goalQueueMode),
      sessionId: metadataValue(chat.sessionId, fallback.sessionId),
    };
  }

  _completeChatMetadata(id, metadata = {}) {
    if (
      metadata.name
      && Object.prototype.hasOwnProperty.call(metadata, 'parentChatId')
      && Object.prototype.hasOwnProperty.call(metadata, 'agent')
      && Object.prototype.hasOwnProperty.call(metadata, 'origin')
    ) {
      return metadata;
    }
    let chat = this.getChat(id);
    return chat ? this._chatMetadata(chat, metadata) : metadata;
  }

  // Takes ownership of chat: the caller must not change it afterwards.
  _rememberChat(chatId, chat) {
    if (this._chatCache.has(chatId)) this._chatCache.delete(chatId);
    this._chatCache.set(chatId, chat);
    this._trimChatCache();
  }

  _trimChatCache() {
    while (this._chatCache.size > this._chatCacheLimit) {
      let evicted = false;
      for (let chatId of this._chatCache.keys()) {
        if (this._dirtyChats.has(chatId)) continue;
        this._chatCache.delete(chatId);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }

  _queueChatWrite(chatId, chat, receipt = null, controlChange = null) {
    this._chatFacts.delete(chatId);
    if (this._journal) {
      this._chatCache.delete(chatId);
      let events = this._journal.write(chat, receipt, controlChange);
      this._deletedChats.delete(chatId);
      this._rememberChat(chatId, this._cloneChat(chat));
      if (events.length) {
        let control = this.sessionControl(chatId);
        this.emit('session', { chatId, sessionId: control.sessionId, events, control });
      }
      return;
    }
    this._sessionFiles.resumeLegacy(chatId);
    this._deletedChats.delete(chatId);
    this._dirtyChats.add(chatId);
    this._chatWriteSeq.set(chatId, ++this._chatWriteClock);
    this._rememberChat(chatId, chat);
    this._scheduleChatWrite(chatId);
  }

  // One waiting write per chat: a write that starts later reads the newest state, so earlier waiting ones add nothing.
  _scheduleChatWrite(chatId) {
    if (this._chatWriteWaiting.has(chatId)) return;
    this._chatWriteWaiting.add(chatId);
    this._chatFileQueue = this._chatFileQueue
      .then(() => this._writeChatFile(chatId))
      .catch((err) => {
        console.warn(`[StateGraph] Chat write queue stopped on an unexpected error (${err.code ?? 'error'}); later writes go on.`);
      });
  }

  // Never rejects: a failure is logged and leaves the chat due. The blocks are read lazily after the first await, so
  // the chat object must not change once queued: writers replace its top level, its messages array and each message
  // (see _chatUpdate and storeChatEvent) and never edit them in place. A newer message only supersedes this write, so
  // the finished write still lands and the chat stays due until the newest state is stored; a flush, delete or reset
  // makes it stale and it is dropped.
  async _writeChatFile(chatId) {
    this._chatWriteWaiting.delete(chatId);
    if (!this._dirtyChats.has(chatId) || this._deletedChats.has(chatId)) return;
    let seq = this._chatWriteSeq.get(chatId);
    let flight = { stale: false };
    this._chatWriteInFlight.set(chatId, flight);
    let filePath = path.join(this._chatsDir, `${chatId}.json`);
    let tmpPath = path.join(this._chatsDir, `.${chatId}.${process.pid}.${seq}.tmp`);
    try {
      let blocks = this._chatFileText(chatId);
      await fsp.mkdir(this._chatsDir, { recursive: true });
      let handle = await fsp.open(tmpPath, 'w');
      try {
        for (let block of blocks) await writeAllAsync(handle, block);
      } finally {
        await handle.close();
      }
      if (flight.stale || this._deletedChats.has(chatId)) {
        fs.rmSync(tmpPath, { force: true });
        return;
      }
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      this._failChatWrite(chatId, tmpPath, err);
      return;
    } finally {
      if (this._chatWriteInFlight.get(chatId) === flight) this._chatWriteInFlight.delete(chatId);
    }
    this._clearChatRetry(chatId);
    if (this._chatWriteSeq.get(chatId) === seq) this._dirtyChats.delete(chatId);
    this._trimChatCache();
  }

  _chatFileText(chatId) {
    let chat = this._chatCache.get(chatId);
    if (!chat) throw new Error('newest state is not in memory');
    return jsonBlocks(chat);
  }

  _invalidateChatWrite(chatId) {
    let flight = this._chatWriteInFlight.get(chatId);
    if (flight) flight.stale = true;
  }

  _failChatWrite(chatId, tmpPath, err) {
    fs.rmSync(tmpPath, { force: true });
    let attempts = (this._chatWriteRetries.get(chatId)?.attempts ?? 0) + 1;
    console.warn(`[StateGraph] Chat file write failed (attempt ${attempts}, ${err.code ?? 'error'}); the newest state stays pending for a retry or the exit flush.`);
    this._clearChatRetry(chatId);
    if (attempts > CHAT_WRITE_RETRY_LIMIT) {
      this._chatWriteRetries.set(chatId, { attempts, timer: null });
      return;
    }
    let delay = Math.min(CHAT_WRITE_RETRY_MAX_MS, CHAT_WRITE_RETRY_BASE_MS * 2 ** (attempts - 1));
    let timer = setTimeout(() => {
      this._chatWriteRetries.set(chatId, { attempts, timer: null });
      if (this._dirtyChats.has(chatId)) this._scheduleChatWrite(chatId);
    }, delay);
    timer.unref();
    this._chatWriteRetries.set(chatId, { attempts, timer });
  }

  _clearChatRetry(chatId) {
    let entry = this._chatWriteRetries.get(chatId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this._chatWriteRetries.delete(chatId);
  }

  _queueChatDelete(chatId) {
    this._chatFacts.delete(chatId);
    let sessionId = this._journal?.open(chatId)?.sessionId;
    this._sessionFiles.forget(chatId);
    this._chatCache.delete(chatId);
    this._dirtyChats.delete(chatId);
    this._chatWriteSeq.delete(chatId);
    this._invalidateChatWrite(chatId);
    this._clearChatRetry(chatId);
    this._deletedChats.add(chatId);
    if (this._journal) {
      fs.rmSync(this._journal.paths(chatId).file, { force: true });
      if (sessionId) this.emit('session', { chatId, sessionId, deleted: true, events: [], control: null });
      return;
    }
    this._chatFileQueue = this._chatFileQueue.then(() => {
      if (!this._deletedChats.has(chatId)) return;
      fs.rmSync(path.join(this._chatsDir, `${chatId}.json`), { force: true });
    }).catch((err) => {
      console.warn(`[StateGraph] Failed to delete chat file ${chatId}:`, err.message);
    });
  }

  // Synchronous flush for process exit. One chat's failure keeps that chat due and does not stop the others.
  _flushChatFilesSync() {
    try {
      fs.mkdirSync(this._chatsDir, { recursive: true });
    } catch (err) {
      console.warn('[StateGraph] Failed to flush chat files:', err.code ?? 'error');
      return;
    }
    for (let chatId of [...this._dirtyChats]) {
      try {
        let chat = this._chatCache.get(chatId);
        if (!chat) throw new Error('newest state is not in memory');
        this._replaceChatFileSync(chatId, chat);
        this._dirtyChats.delete(chatId);
        this._chatWriteSeq.delete(chatId);
        this._invalidateChatWrite(chatId);
        this._clearChatRetry(chatId);
      } catch (err) {
        console.warn(`[StateGraph] Failed to flush a chat file (${err.code ?? 'error'}); it stays pending.`);
      }
    }
    for (let chatId of [...this._deletedChats]) {
      try {
        fs.rmSync(path.join(this._chatsDir, `${chatId}.json`), { force: true });
        this._deletedChats.delete(chatId);
      } catch (err) {
        console.warn(`[StateGraph] Failed to delete a chat file (${err.code ?? 'error'}).`);
      }
    }
    this._trimChatCache();
  }

  _replaceChatFileSync(chatId, chat) {
    let filePath = path.join(this._chatsDir, `${chatId}.json`);
    let tmpPath = path.join(this._chatsDir, `.${chatId}.${process.pid}.exit.tmp`);
    try {
      let fd = fs.openSync(tmpPath, 'w');
      try {
        for (let block of jsonBlocks(chat)) writeAllSync(fd, block);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }
  }

  // Deep merge (target shape preserved, source values applied).
  _deepMerge(target, source) {
    let result = { ...target };
    for (let [key, val] of Object.entries(source)) {
      if (val && typeof val === 'object' && !Array.isArray(val) &&
          result[key] && typeof result[key] === 'object' && !Array.isArray(result[key])) {
        result[key] = this._deepMerge(result[key], val);
      } else {
        result[key] = val;
      }
    }
    return result;
  }

  // ── Project Helpers ────────────────────────────────────

  /**
   * Add or update a project.
   * @param {{ name?: string, path: string, color?: string, cli?: object }} proj
   * @param {string} [source]
   * @returns {{ id: string }}
   */
  addProject(proj, source = 'system') {
    assertNotManagedPath(proj.path, readScanSettings(this), 'register as a project');
    // Find existing by path
    let projects = this._state.projects || {};
    for (let [id, p] of Object.entries(projects)) {
      if (p.path === proj.path) {
        this.commit([{ op: 'merge', path: `projects/${id}`, value: {
          name: proj.name || p.name,
          lastOpened: Date.now(),
          ...(proj.color ? { color: proj.color } : {}),
          ...(proj.cli ? { cli: { ...p.cli, ...proj.cli } } : {}),
        }}], source);
        return { id };
      }
    }

    let id = crypto.randomUUID().slice(0, 8);
    this.commit([{ op: 'set', path: `projects/${id}`, value: {
      name: proj.name || path.basename(proj.path),
      path: proj.path,
      color: proj.color || `hsl(${Math.floor(Math.random() * 360)}, 65%, 55%)`,
      lastOpened: Date.now(),
      open: false,
      cli: proj.cli || null,
    }}], source);
    return { id };
  }

  // Get sorted project history list.
  getProjectHistory() {
    return Object.entries(this._state.projects || {}).map(([id, p]) => ({ id, ...p }))
      .sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
  }

  // Get IDs of open project tabs.
  getActiveProjectIds() {
    return Object.entries(this._state.projects || {})
      .filter(([, p]) => p.open)
      .map(([id]) => id);
  }

  // ── Chat Helpers ───────────────────────────────────────
  // Chat messages stay in individual files (can be large).
  // Graph stores metadata only.

  // List chat metadata (sorted by updatedAt).
  listChats() {
    return Object.entries(this._state.chats || {})
      .map(([id, c]) => ({ id, ...this._completeChatMetadata(id, c) }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /**
   * Create a new chat.
   * @param {Object|{ projectId?: string, name?: string, adapter?: string, model?: string, provider?: string, reasoningEffort?: string, serviceTier?: string, agent?: string, agent_slug?: string, approval_mode?: string, resource_group?: string, chatType?: string }} opts
   * @param {string} [source]
   * @returns {{ id: string }}
   */
  createChat(opts = {}, source = 'system') {
    let id = crypto.randomUUID().slice(0, 12);
    let now = Date.now();
    let origin = normalizeChatOrigin(opts.origin || source);
    let agent = resolveChatCreationAgent(opts);

    // Metadata in graph
    this.commit([{ op: 'set', path: `chats/${id}`, value: {
      name: opts.name || 'New Chat',
      projectId: opts.projectId || null,
      parentChatId: opts.parentChatId || null,
      workItemKey: opts.workItemKey || null,
      adapter: opts.adapter || 'pool',
      agent,
      provider: opts.provider || null,
      model: opts.model || null,
      reasoningEffort: opts.reasoningEffort ?? null,
      serviceTier: opts.serviceTier ?? null,
      approval_mode: opts.approval_mode || null,
      resource_group: opts.resource_group || null,
      chatType: opts.chatType || null,
      agentIcon: opts.agentIcon || null,
      agentColor: opts.agentColor || null,
      origin,
      messageCount: 0,
      lastMessage: '',
      updatedAt: now,
      createdAt: now,
      pendingTaskId: null,
      activeGoalId: opts.activeGoalId || null,
      goalIntentActive: Boolean(opts.goalIntentActive),
      goalQueueMode: opts.goalQueueMode || null,
    }}], source);

    // Full chat data in file
    let chatData = {
      id,
      projectId: opts.projectId || null,
      parentChatId: opts.parentChatId || null,
      workItemKey: opts.workItemKey || null,
      name: opts.name || 'New Chat',
      adapter: opts.adapter || 'pool',
      agent,
      provider: opts.provider || null,
      model: opts.model || null,
      reasoningEffort: opts.reasoningEffort ?? null,
      serviceTier: opts.serviceTier ?? null,
      approval_mode: opts.approval_mode || null,
      resource_group: opts.resource_group || null,
      chatType: opts.chatType || null,
      agentIcon: opts.agentIcon || null,
      agentColor: opts.agentColor || null,
      origin,
      messages: [],
      createdAt: now,
      updatedAt: now,
      activeGoalId: opts.activeGoalId || null,
      goalIntentActive: Boolean(opts.goalIntentActive),
      goalQueueMode: opts.goalQueueMode || null,
    };
    this._queueChatWrite(id, cloneValue(chatData));

    return { id };
  }

  // Get full chat data (with messages) from file.
  getChat(chatId) {
    let chat = this.readWorkingChat(chatId);
    return chat ? this._cloneChat(chat) : null;
  }

  // The newest state of a chat without a copy: what getChat copies. With the session journal it also holds an answer
  // still being streamed, which the settled chat of readChatSnapshot lacks, so everything that writes a chat back starts
  // from here. The caller changes neither the chat nor one of its messages; it replaces them. A chat can be large, so
  // a path that runs per streamed event or per turn reads it here.
  readWorkingChat(chatId) {
    return this._chatCache.get(chatId) ?? this.readChatSnapshot(chatId);
  }

  // Read-only server projections. Never pass the cached object to a writer.
  readChatSnapshot(chatId) {
    if (this._deletedChats.has(chatId)) return null;
    if (this._journal) return this._journal.open(chatId)?.chat ?? null;
    if (this._chatCache.has(chatId)) {
      let chat = this._chatCache.get(chatId);
      this._chatCache.delete(chatId);
      this._chatCache.set(chatId, chat);
      return chat;
    }
    let file = path.join(this._chatsDir, `${chatId}.json`);
    if (!fs.existsSync(file)) return null;
    try {
      let chat = JSON.parse(fs.readFileSync(file, 'utf8'));
      this._rememberChat(chatId, chat);
      return this._chatCache.get(chatId) ?? chat;
    }
    catch { return null; }
  }

  /**
   * A small value read from a stored chat, for reads that repeat over many chats. It outlives the chat cache and
   * ends with the next write to the chat or its deletion. Return primitives or fresh objects, never a part of the chat.
   * @template T
   * @param {string} chatId
   * @param {string} key names the value within the chat
   * @param {(chat: Record<string, any>) => T} read
   * @returns {T|null} null without a readable chat
   */
  chatFact(chatId, key, read) {
    let facts = this._chatFacts.get(chatId);
    if (facts?.has(key)) return facts.get(key);
    let chat = this.readChatSnapshot(chatId);
    if (!chat) return null;
    let value = read(chat);
    if (!facts) this._chatFacts.set(chatId, facts = new Map());
    facts.set(key, value);
    return value;
  }

  getChatMessagePage(chatId, opts = {}) {
    if (this._deletedChats.has(chatId)) return null;
    let chat = this._journal ? this.readChatSnapshot(chatId) : this._chatCache.get(chatId);
    if (!chat) {
      let file = path.join(this._chatsDir, `${chatId}.json`);
      if (!fs.existsSync(file)) return null;
      try {
        chat = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    }
    let messages = Array.isArray(chat.messages) ? chat.messages : [];
    if (opts.select) messages = opts.select(messages);
    let total = messages.length;
    let rawLimit = Number(opts.limit);
    let limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(CHAT_MESSAGE_PAGE_LIMIT_MAX, Math.floor(rawLimit))
      : CHAT_MESSAGE_PAGE_LIMIT;
    let start = Math.max(0, total - limit);
    let end = total;

    let before = Number(opts.before);
    let offset = Number(opts.offset);
    if (Number.isFinite(before)) {
      end = Math.max(0, Math.min(total, Math.floor(before)));
      start = Math.max(0, end - limit);
    } else if (Number.isFinite(offset)) {
      start = Math.max(0, Math.min(total, Math.floor(offset)));
      end = Math.max(start, Math.min(total, start + limit));
    }

    return {
      chatId,
      total,
      start,
      end,
      limit,
      hasBefore: start > 0,
      hasAfter: end < total,
      messages: JSON.parse(JSON.stringify(messages.slice(start, end))),
    };
  }

  /**
   * @param {string} chatId
   * @returns {Record<string, any>|null}
   */
  sessionControl(chatId) {
    let state = this._journal?.open(chatId);
    return state ? sessionControl(state, this) : null;
  }

  /**
   * @param {string} chatId
   * @param {string} taskId
   * @returns {string|null}
   */
  sessionSettled(chatId, taskId) {
    return this._journal?.open(chatId)?.outcomes.get(taskId) ?? null;
  }

  /**
   * @param {string} chatId
   * @param {number} [fromSeq]
   * @param {number} [limit]
   * @returns {Record<string, any>|null}
   */
  sessionEvents(chatId, fromSeq, limit) {
    return this._journal?.follow(this, chatId, fromSeq, limit) ?? null;
  }

  // A new HTTP identity must never spend the same accepted prompt twice, including
  // a replay through the other execution route or after the HTTP receipt expired.
  _promptState(chatId, requestId, identity) {
    let state = this._journal?.open(chatId);
    let receipt = state?.receipts.get(requestId);
    if (!identity || receipt?.kind !== 'user/message' || receipt.scope !== checksum(identity)) {
      throw Object.assign(new Error('Missing prompt receipt.'), { status: 403 });
    }
    if (state.receipts.has('pool:' + requestId)) {
      throw Object.assign(new Error('Prompt already reserved. Check the chat.'), { status: 409 });
    }
    // A delayed launch from another window must not run behind a newer prompt.
    // A settled direct receipt can still be read without starting the adapter.
    if (!state.outcomes.has('direct:' + requestId)
      && state.chat.messages.findLast(row => row.role === 'user')?.requestId !== requestId) {
      throw Object.assign(new Error('A newer message superseded this prompt.'), { status: 409 });
    }
    return state;
  }

  /**
   * @param {string} chatId
   * @param {string} requestId
   * @param {string} identity
   * @returns {void}
   */
  reservePoolRun(chatId, requestId, identity) {
    let state = this._promptState(chatId, requestId, identity);
    if (state.receipts.has('direct:' + requestId) || this.get('chats/' + chatId)?.archivedAt) {
      throw Object.assign(new Error('Prompt is no longer available.'), { status: 409 });
    }
    this._queueChatWrite(chatId, this.getChat(chatId), { kind: 'turn/reserved', requestId: 'pool:' + requestId });
  }

  /**
   * A settled turn remains readable by its owner even when the adapter is offline.
   * @param {string} chatId
   * @param {string} requestId
   * @param {string} identity
   * @returns {{recorded: boolean, status: string, control: Record<string, any>}|null}
   */
  directRunReceipt(chatId, requestId, identity) {
    let state = this._promptState(chatId, requestId, identity);
    let runId = 'direct:' + requestId;
    let status = state.outcomes.get(runId);
    if (status) return { recorded: true, status, control: sessionControl(state, this) };
    if (state.receipts.has(runId) || state.chat.pendingTaskId) {
      throw Object.assign(new Error('Run unconfirmed. Check the chat before retrying.'), { status: 409 });
    }
    if (this.get('chats/' + chatId)?.archivedAt) {
      throw Object.assign(new Error('Archived chat.'), { status: 409 });
    }
    return null;
  }

  /**
   * Recheck after admission and reserve before invoking the adapter.
   * @param {string} chatId
   * @param {string} requestId
   * @param {string} [identity]
   * @returns {boolean}
   */
  reserveDirectRun(chatId, requestId, identity = 'local') {
    if (this.directRunReceipt(chatId, requestId, identity)) return false;
    let runId = 'direct:' + requestId;
    let chat = this.getChat(chatId);
    chat.pendingTaskId = runId;
    this._queueChatWrite(chatId, chat, { kind: 'turn/start', requestId: runId });
    return true;
  }

  /**
   * @param {string} chatId
   * @param {string} requestId
   * @param {Record<string, any>[]} messages
   * @param {string} status
   * @returns {void}
   */
  settleDirectRun(chatId, requestId, messages, status) {
    let runId = 'direct:' + requestId;
    let state = this._journal?.open(chatId);
    if (!state?.receipts.has(runId) || state.outcomes.has(runId)) return;
    let chat = this.getChat(chatId);
    let now = Date.now();
    chat.messages.push(...messages.map(row => ({ ...cloneValue(row), ts: now, requestId })));
    if (chat.pendingTaskId === runId) chat.pendingTaskId = null;
    chat.lastTaskStatus = status;
    chat.updatedAt = now;
    this._queueChatWrite(chatId, chat, {
      kind: 'turn/end', requestId: 'terminal:' + runId, taskId: runId, status,
    });
    let meta = this.get('chats/' + chatId);
    this.merge('chats/' + chatId, { ...this._chatMetadata(chat, meta), pendingTaskId: null, lastTaskStatus: status }, 'chat');
  }

  /**
   * @param {Record<string, any>} command
   * @param {string} [identity]
   * @returns {{ok: boolean, requestId: string, sessionId: string, seq: number, replayed?: boolean}}
   */
  chatCommand(command, identity = 'local') {
    if (!this._journal || !identity) throw Object.assign(new Error('Chat command unavailable.'), { status: 403 });
    let { chatId, sessionId, requestId } = command;
    let state = this._journal.open(chatId);
    let meta = this.get('chats/' + chatId);
    if (!meta) throw Object.assign(new Error('Unknown chat.'), { status: 404 });
    let change = prepareChatCommand(state, command, identity, Boolean(meta.archivedAt));
    if (change.result) return change.result;
    this._queueChatWrite(chatId, change.chat, change.receipt);
    this.merge('chats/' + chatId, this._chatMetadata(change.chat, meta), 'chat-command');
    return { ok: true, requestId, sessionId, seq: state.receipts.get(requestId).seq };
  }

  // Append message + update metadata.
  appendChatMessage(chatId, msg) {
    let chat = this._chatUpdate(chatId);
    if (!chat) return;
    chat.messages.push({ ...cloneValue(msg), ts: Date.now() });
    chat.updatedAt = Date.now();
    this._queueChatWrite(chatId, chat);

    this.commit([{
      op: 'merge',
      path: `chats/${chatId}`,
      value: this._chatMetadata(chat, this.get(`chats/${chatId}`) || {}),
    }], 'chat');
  }

  /**
   * Replace all messages in a chat. The chat takes the messages, not the list: one it already stores (a list built
   * from readWorkingChat) is kept as it is, any other is copied.
   * @param {string} chatId
   * @param {Record<string, any>[]} messages
   * @param {Record<string, any>|null} [receipt]
   * @returns {void}
   */
  replaceChatMessages(chatId, messages, receipt = null) {
    let chat = this._chatUpdate(chatId);
    if (!chat) return;
    let stored = new Set(chat.messages);
    chat.messages = messages.map(message => (stored.has(message) ? message : cloneValue(message)));
    chat.updatedAt = Date.now();
    this._queueChatWrite(chatId, chat, receipt);

    this.commit([{
      op: 'merge',
      path: `chats/${chatId}`,
      value: this._chatMetadata(chat, this.get(`chats/${chatId}`) || {}),
    }], 'chat');
  }

  /**
   * Append a chat event once per idempotency key, with the chat's next sequence number
   * (src/node/chat-events/chat-event.js). With `upsert`, a stored event of the same key is updated in place.
   * @param {string} chatId
   * @param {import('./chat-events/chat-event.js').ChatEventInput} event
   * @param {{upsert?: boolean}} [options]
   * @returns {object|null} the stored event, or null when the chat is unknown or nothing changed
   */
  appendChatEvent(chatId, event, options = {}) {
    let chat = this._chatUpdate(chatId);
    if (!chat) return null;
    let stored = storeChatEvent(chat, cloneValue(event), options);
    if (!stored) return null;
    chat.updatedAt = Date.now();
    this._queueChatWrite(chatId, chat);
    this.commit([{
      op: 'merge',
      path: `chats/${chatId}`,
      value: this._chatMetadata(chat, this.get(`chats/${chatId}`) || {}),
    }], 'chat-event');
    return cloneValue(stored.message);
  }

  appendChatProjectTransactions(chatId, transactions) {
    let chat = this._chatUpdate(chatId);
    if (!chat || !Array.isArray(transactions) || transactions.length === 0) return [];

    let existing = Array.isArray(chat.projectTransactions) ? chat.projectTransactions : [];
    let seen = new Set(existing.map((transaction) => `${transaction.targetProject || ''}:${transaction.id}`));
    let nextTransactions = [];

    for (let transaction of transactions) {
      let key = `${transaction.targetProject || ''}:${transaction.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      nextTransactions.push(cloneValue(transaction));
    }

    if (nextTransactions.length === 0) return [];

    chat.projectTransactions = [...existing, ...nextTransactions];
    chat.updatedAt = Date.now();
    this._queueChatWrite(chatId, chat);

    this.commit([{ op: 'merge', path: `chats/${chatId}`, value: {
      projectTransactionCount: chat.projectTransactions.length,
      updatedAt: chat.updatedAt,
    }}], 'chat');

    return cloneValue(nextTransactions);
  }

  _mergeChatFile(chatId, updates = {}) {
    let chat = this._chatUpdate(chatId);
    if (!chat) return null;
    Object.assign(chat, updates, { updatedAt: Date.now() });
    this._queueChatWrite(chatId, chat);
  }

  getChatGoal(goalId) {
    let goal = this.get(`goals/${goalId}`);
    return goal ? JSON.parse(JSON.stringify({ id: goalId, ...goal })) : null;
  }

  _normalizeGoalQueue(queue = []) {
    if (!Array.isArray(queue)) return [];
    return queue
      .map(normalizeChatGoalQueueMessage)
      .filter((item) => item.id && item.text);
  }

  _setChatGoalQueue(goalId, current, queue, source, now = Date.now()) {
    let next = {
      ...current,
      queue: this._normalizeGoalQueue(queue),
      updatedAt: now,
      updatedBy: source,
    };
    this.commit([{ op: 'set', path: `goals/${goalId}`, value: next }], source);
    this.flush();
    if (this._journal && current.chatId && this.get('chats/' + current.chatId)?.activeGoalId === goalId) {
      let chat = this.getChat(current.chatId);
      if (chat) this._queueChatWrite(current.chatId, chat, null, 'queue/updated');
    }
    return { id: goalId, ...next };
  }

  _appendGoalScopeChange(current, item, source, now = Date.now()) {
    let existing = Array.isArray(current.scopeChangelog) ? current.scopeChangelog : [];
    let text = String(item?.text || '').replace(/\s+/g, ' ').trim();
    let entry = {
      id: crypto.randomUUID().slice(0, 12),
      messageId: item?.id || null,
      delivery: item?.delivery || null,
      status: item?.status || null,
      textPreview: text.length > 240 ? `${text.slice(0, 237)}...` : text,
      appliedAt: item?.appliedAt || now,
      appliedBy: item?.updatedBy || source,
      createdAt: now,
    };
    return [...existing, entry].slice(-50);
  }

  listChatGoals({ chatId = null, projectId = null, status = null } = {}) {
    let statusFilter = status ? normalizeChatGoalStatus(status) : null;
    return Object.entries(this._state.goals || {})
      .map(([id, goal]) => ({ id, ...goal }))
      .filter((goal) => !chatId || goal.chatId === chatId)
      .filter((goal) => !projectId || goal.projectId === projectId)
      .filter((goal) => !statusFilter || normalizeChatGoalStatus(goal.status) === statusFilter)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  createChatGoal(opts = {}, source = 'system') {
    let normalized = normalizeChatGoalInput(opts);
    let id = opts.id || crypto.randomUUID().slice(0, 12);
    let now = Date.now();
    let chatId = opts.chatId || opts.chat_id || null;
    let projectId = opts.projectId || opts.project_id || null;
    if (chatId && !projectId) {
      let chatMeta = this.get(`chats/${chatId}`);
      let chatFile = this.readWorkingChat(chatId);
      projectId = chatMeta?.projectId || chatFile?.projectId || null;
    }
    let goal = {
      title: normalized.title,
      description: normalized.description,
      status: normalized.status,
      chatId,
      projectId,
      context: normalized.context,
      scenarios: normalized.scenarios,
      queue: this._normalizeGoalQueue(opts.queue),
      scopeChangelog: Array.isArray(opts.scopeChangelog) ? opts.scopeChangelog.slice(-50) : [],
      createdBy: opts.createdBy || opts.created_by || source,
      updatedBy: opts.updatedBy || opts.updated_by || source,
      createdAt: now,
      updatedAt: now,
    };

    let ops = [{ op: 'set', path: `goals/${id}`, value: goal }];
    if (chatId && normalized.status === 'active') {
      ops.push({ op: 'merge', path: `chats/${chatId}`, value: { activeGoalId: id, updatedAt: now } });
    }
    this.commit(ops, source);
    if (chatId && normalized.status === 'active') this._mergeChatFile(chatId, { activeGoalId: id });
    this.flush();
    return { id, ...goal };
  }

  enqueueChatGoalMessage(goalId, message = {}, source = 'system') {
    let current = this.get(`goals/${goalId}`);
    if (!current) return null;
    let now = Date.now();
    let item = normalizeChatGoalQueueMessage({
      ...message,
      id: message.id || crypto.randomUUID().slice(0, 12),
      status: message.status || 'queued',
      createdAt: message.createdAt || now,
      updatedAt: now,
      appliedAt: message.status === 'applied' ? (message.appliedAt || now) : message.appliedAt,
      discardedAt: message.status === 'discarded' ? (message.discardedAt || now) : message.discardedAt,
      createdBy: message.createdBy || message.created_by || source,
      updatedBy: message.updatedBy || message.updated_by || source,
    });
    if (!item.text) return null;
    let queue = [...this._normalizeGoalQueue(current.queue), item];
    let nextCurrent = item.status === 'applied'
      ? { ...current, scopeChangelog: this._appendGoalScopeChange(current, item, source, now) }
      : current;
    let goal = this._setChatGoalQueue(goalId, nextCurrent, queue, source, now);
    return { goal, item };
  }

  listChatGoalQueue(goalId, { delivery = null, status = 'queued' } = {}) {
    let goal = this.get(`goals/${goalId}`);
    if (!goal) return null;
    let deliveryFilter = delivery ? normalizeChatGoalQueueDelivery(delivery) : null;
    let statusFilter = status ? normalizeChatGoalQueueStatus(status) : null;
    return this._normalizeGoalQueue(goal.queue)
      .filter((item) => !deliveryFilter || item.delivery === deliveryFilter)
      .filter((item) => !statusFilter || item.status === statusFilter);
  }

  updateChatGoalQueueMessage(goalId, messageId, updates = {}, source = 'system') {
    let current = this.get(`goals/${goalId}`);
    if (!current) return null;
    let now = Date.now();
    let found = null;
    let shouldAppendScopeChange = false;
    let queue = this._normalizeGoalQueue(current.queue).map((item) => {
      if (item.id !== messageId) return item;
      let status = updates.status ? normalizeChatGoalQueueStatus(updates.status) : item.status;
      let next = normalizeChatGoalQueueMessage({
        ...item,
        ...updates,
        status,
        updatedAt: now,
        updatedBy: updates.updatedBy || updates.updated_by || source,
      });
      if (status === 'applied' && !next.appliedAt) next.appliedAt = now;
      if (status === 'discarded' && !next.discardedAt) next.discardedAt = now;
      shouldAppendScopeChange = status === 'applied' && item.status !== 'applied';
      found = next;
      return next;
    });
    if (!found) return null;
    let nextCurrent = shouldAppendScopeChange
      ? { ...current, scopeChangelog: this._appendGoalScopeChange(current, found, source, now) }
      : current;
    let goal = this._setChatGoalQueue(goalId, nextCurrent, queue, source, now);
    return { goal, item: found };
  }

  clearChatGoalQueue(goalId, { status = 'queued' } = {}, source = 'system') {
    let current = this.get(`goals/${goalId}`);
    if (!current) return null;
    let statusFilter = status ? normalizeChatGoalQueueStatus(status) : null;
    let queue = this._normalizeGoalQueue(current.queue);
    let remaining = queue.filter((item) => statusFilter && item.status !== statusFilter);
    let cleared = queue.filter((item) => !statusFilter || item.status === statusFilter);
    let goal = this._setChatGoalQueue(goalId, current, remaining, source);
    return { goal, cleared };
  }

  updateChatGoal(goalId, updates = {}, source = 'system') {
    let current = this.get(`goals/${goalId}`);
    if (!current) return null;
    let now = Date.now();
    let status = updates.status ? normalizeChatGoalStatus(updates.status) : current.status;
    let next = {
      ...current,
      ...normalizeChatGoalInput({ ...current, ...updates, status }),
      status,
      queue: this._normalizeGoalQueue(updates.queue || current.queue),
      scopeChangelog: Array.isArray(updates.scopeChangelog)
        ? updates.scopeChangelog.slice(-50)
        : (Array.isArray(current.scopeChangelog) ? current.scopeChangelog : []),
      updatedBy: updates.updatedBy || updates.updated_by || source,
      updatedAt: now,
    };

    let reason = updates.reason || updates.blockedReason || updates.completedReason || '';
    if (status === 'blocked') {
      next.blockedAt = updates.blockedAt || current.blockedAt || now;
      next.blockedReason = String(reason || current.blockedReason || '').trim();
    }
    if (status === 'paused') {
      next.pausedAt = updates.pausedAt || current.pausedAt || now;
      next.pausedReason = String(reason || current.pausedReason || '').trim();
    }
    if (status === 'completed') {
      next.completedAt = updates.completedAt || current.completedAt || now;
      next.completedReason = String(reason || current.completedReason || '').trim();
    }
    if (status === 'active') {
      delete next.pausedAt;
      delete next.pausedReason;
      delete next.completedAt;
      delete next.completedReason;
      delete next.blockedAt;
      delete next.blockedReason;
    }

    let ops = [{ op: 'set', path: `goals/${goalId}`, value: next }];
    if (next.chatId && status === 'active') {
      ops.push({ op: 'merge', path: `chats/${next.chatId}`, value: { activeGoalId: goalId, updatedAt: now } });
    }
    if (next.chatId && ['blocked', 'completed'].includes(status)) {
      let chatMeta = this.get(`chats/${next.chatId}`);
      if (chatMeta?.activeGoalId === goalId) {
        ops.push({ op: 'merge', path: `chats/${next.chatId}`, value: { activeGoalId: null, updatedAt: now } });
      }
    }
    this.commit(ops, source);
    if (next.chatId && status === 'active') {
      this._mergeChatFile(next.chatId, { activeGoalId: goalId });
    }
    if (next.chatId && ['blocked', 'completed'].includes(status)) {
      let chat = this.getChat(next.chatId);
      if (chat?.activeGoalId === goalId) this._mergeChatFile(next.chatId, { activeGoalId: null });
    }
    this.flush();
    return { id: goalId, ...next };
  }

  deleteChatGoal(goalId, source = 'system') {
    let current = this.get(`goals/${goalId}`);
    if (!current) return null;
    let now = Date.now();
    let ops = [{ op: 'delete', path: `goals/${goalId}` }];
    if (current.chatId) {
      let chatMeta = this.get(`chats/${current.chatId}`);
      if (chatMeta?.activeGoalId === goalId) {
        ops.push({ op: 'merge', path: `chats/${current.chatId}`, value: { activeGoalId: null, updatedAt: now } });
      }
    }
    this.commit(ops, source);
    if (current.chatId) {
      let chat = this.getChat(current.chatId);
      if (chat?.activeGoalId === goalId) this._mergeChatFile(current.chatId, { activeGoalId: null });
    }
    this.flush();
    return { id: goalId, ...current, status: 'deleted', deletedAt: now, updatedAt: now, updatedBy: source };
  }

  selectChatGoal(chatId, goalId = null, source = 'system') {
    if (!chatId) throw new Error('Missing chatId');
    let now = Date.now();
    let goal = goalId ? this.get(`goals/${goalId}`) : null;
    if (goalId && !goal) throw new Error(`Goal not found: ${goalId}`);
    let ops = [{ op: 'merge', path: `chats/${chatId}`, value: { activeGoalId: goalId || null, updatedAt: now } }];
    if (goalId) {
      let chatMeta = this.get(`chats/${chatId}`) || {};
      ops.push({
        op: 'merge',
        path: `goals/${goalId}`,
        value: {
          chatId,
          projectId: goal.projectId || chatMeta.projectId || null,
          updatedAt: now,
          updatedBy: source,
        },
      });
    }
    this.commit(ops, source);
    this._mergeChatFile(chatId, { activeGoalId: goalId || null });
    this.flush();
    return goalId ? this.getChatGoal(goalId) : null;
  }

  // Delete a chat (graph + file).
  deleteChat(chatId, source = 'system') {
    this.commit([
      { op: 'delete', path: `chats/${chatId}` },
      ...(this.get(`chatAccess/${chatId}`) ? [{ op: 'delete', path: `chatAccess/${chatId}` }] : []),
    ], source);
    this._queueChatDelete(chatId);
  }

  // Update chat metadata fields.
  updateChat(chatId, updates, source = 'system') {
    let allowed = new Set(['name', 'adapter', 'model', 'provider', 'reasoningEffort', 'serviceTier', 'chatType', 'agent', 'approval_mode', 'resource_group', 'projectId', 'parentChatId', 'origin', 'lastTaskStatus', 'activeGoalId', 'goalIntentActive', 'goalQueueMode', 'missingSession']);
    let filtered = {};
    let current = this.get(`chats/${chatId}`) || {};
    for (let [k, v] of Object.entries(updates)) {
      if (!allowed.has(k)) continue;
      if (typeof v === 'string' && v.includes('{{')) continue;
      filtered[k] = k === 'origin' ? normalizeChatOrigin(v) : v;
    }
    if ('agent' in filtered || 'adapter' in filtered || 'parentChatId' in filtered) {
      filtered.agent = resolveChatCreationAgent({
        adapter: filtered.adapter ?? current.adapter ?? 'pool',
        parentChatId: filtered.parentChatId ?? current.parentChatId ?? null,
        agent: filtered.agent ?? current.agent ?? null,
      });
    }
    if (Object.keys(filtered).length === 0) return;
    filtered.updatedAt = Date.now();
    this.commit([{ op: 'merge', path: `chats/${chatId}`, value: filtered }], source);

    // Also update file
    let chat = this._chatUpdate(chatId);
    if (chat) {
      Object.assign(chat, filtered);
      this._queueChatWrite(chatId, chat);
    }
  }

  // Update session ID for a chat.
  updateChatSession(chatId, sessionId) {
    let chat = this._chatUpdate(chatId);
    if (!chat) return;
    chat.sessionId = sessionId;
    chat.updatedAt = Date.now();
    this._queueChatWrite(chatId, chat);
    this.commit([{
      op: 'merge',
      path: `chats/${chatId}`,
      value: this._chatMetadata(chat, this.get(`chats/${chatId}`) || {}),
    }], 'chat');
  }

  // Set or clear pending task ID.
  updateChatTask(chatId, taskId, { expectedTaskId = null } = {}) {
    let chat = this._chatUpdate(chatId);
    if (!chat) return;
    if (!taskId && expectedTaskId && chat.pendingTaskId && chat.pendingTaskId !== expectedTaskId) {
      return;
    }
    if (taskId) chat.pendingTaskId = taskId;
    else delete chat.pendingTaskId;
    chat.updatedAt = Date.now();
    this._queueChatWrite(chatId, chat);

    let current = this.get(`chats/${chatId}`) || {};
    let fallback = taskId ? current : { ...current, pendingTaskId: null };
    this.commit([{
      op: 'merge',
      path: `chats/${chatId}`,
      value: this._chatMetadata(chat, fallback),
    }], 'chat');
  }

  // ── Project Mutation Helpers ───────────────────────────

  // Remove a project from the graph.
  removeProject(id, source = 'system') {
    if (!this.hasProject(id)) return false;
    this.del(`projects/${id}`, source);
    return true;
  }

  /**
   * Whether an id names a registered project, not a path below one or an inherited property.
   * @param {unknown} id
   * @returns {boolean}
   */
  hasProject(id) {
    return typeof id === 'string' && Object.hasOwn(this._state.projects ?? {}, id);
  }

  /**
   * Update project fields (merge).
   * @param {string} id
   * @param {Record<string, any>} updates
   * @param {string} [source]
   * @returns {boolean} whether the project exists
   */
  updateProject(id, updates, source = 'system') {
    if (!this.hasProject(id)) return false;
    if (Object.keys(updates).length === 0) return true;
    this.merge(`projects/${id}`, {
      ...updates,
      ...('teamMemoryKey' in updates ? { teamMemoryKey: workspaceKey(updates.teamMemoryKey) } : {}),
      updatedAt: Date.now(),
    }, source);
    return true;
  }

  // Toggle project open/close tab.
  setProjectOpen(id, open, source = 'system') {
    return this.updateProject(id, { open }, source);
  }

  // ── Settings Helpers ───────────────────────────────────

  // Read all settings.
  getSettings() {
    return this._state.settings || {};
  }

  // Merge settings (shallow).
  setSettings(updates, source = 'system') {
    this.merge('settings', updates, source);
  }

  // Get provider models for a specific provider.
  getProviderModels(provider) {
    return this._state.settings?.providerModels?.[provider] || [];
  }

  // Get all provider model configs.
  getAllProviderModels() {
    return this._state.settings?.providerModels || {};
  }

  // Set models for a provider.
  setProviderModels(provider, models, source = 'system') {
    let pm = { ...(this._state.settings?.providerModels || {}), [provider]: models };
    this.merge('settings', { providerModels: pm }, source);
  }

  // Read global CLI config.
  getGlobalCli() {
    return this._state.settings?.globalCli || {};
  }

  // Set global CLI config.
  setGlobalCli(cli, source = 'system') {
    this.merge('settings', { globalCli: cli }, source);
  }
}


// ═════════════════════════════════════════════════════════
//  Singleton + Backpressure Constants Export
// ═════════════════════════════════════════════════════════

/** @type {StateGraph|null} */
let _instance = null;

/**
 * The StateGraph of this process when one exists; never creates one.
 * @returns {StateGraph|null}
 */
export function existingStateGraph() {
  return _instance;
}

/**
 * Get or create the global StateGraph instance.
 * @returns {StateGraph}
 */
export function getStateGraph() {
  if (!_instance) {
    // Only the long-lived backend process (PORTAL_BACKEND=1) enforces single-writer ownership; ephemeral
    // CLI invocations that read state must not claim it.
    let ownershipGuard = process.env.PORTAL_BACKEND === '1';
    // Published only after a successful load: a failed load must not leave an unloaded default state behind
    // that a later call would write over the files.
    let instance = new StateGraph({
      ownershipGuard,
      ...(ownershipGuard ? { reconcileRunningTask: defaultLoadReconciler() } : {}),
    });
    instance.load();
    _instance = instance;

    if (ownershipGuard) {
      _instance.on('ownership-lost', () => {
        console.error('[portal] Another backend has taken ownership of the state snapshot; this instance is a stale duplicate and is exiting to avoid clobbering shared state.');
        process.exit(0);
      });
    }

    process.on('beforeExit', () => _instance.flush());
    // Synchronous and independent of other listeners: a handler that calls process.exit() first still flushes here.
    // First of all, as an isolated run removes its state folder at exit.
    process.prependListener('exit', () => {
      // A lost ownership found here ends nothing: the process exits already, and the other handlers still run.
      _instance.removeAllListeners('ownership-lost');
      _instance.flush();
    });
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
  }
  return _instance;
}

// Max WS queue size before disconnecting slow client.
export { MAX_WS_QUEUE };
