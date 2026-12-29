import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isIsolationMode } from '../../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { OperationLedger } from '../../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { readLedgerFile } from '../../../packages/agent-pool-mcp/src/operations/operation-records.js';
import { parentLease } from '../../../packages/agent-pool-mcp/src/operations/nested-lease.js';
import { readProcessTable, identityState } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { platformSupport } from './playwright-provisioner.js';
import { createManagedPlaywrightStatus } from './managed-playwright-status.js';
import { readManagedEnablement } from './managed-playwright-recovery.js';
import { browserSlotDirectory, browserSlotPath } from './managed-playwright-borrow.js';

const HANDOFF = 'PORTAL_BROWSER_GATE_HANDOFF';

/**
 * @param {string} installRoot
 * @param {string} ledgerDir
 * @param {string} trustedState
 * @returns {boolean}
 */
export function matchesBrowserGateLocation(installRoot, ledgerDir, trustedState) {
  return installRoot === path.join(trustedState, 'managed-tools', 'playwright')
    && ledgerDir === path.join(trustedState, 'agent-pool-ledger');
}

function assertLedgerLocation(installRoot, ledgerDir) {
  let user = os.userInfo();
  if (user.uid < 0) throw new Error('Browser gate ownership cannot be verified on this platform.');
  let trustedState = path.join(user.homedir, '.agent-portal');
  if (!matchesBrowserGateLocation(installRoot, ledgerDir, trustedState)
    || fs.realpathSync(trustedState) !== trustedState
    || fs.realpathSync(ledgerDir) !== ledgerDir) {
    throw new Error('Managed browser gate requires the canonical account installation and host ledger.');
  }
  for (let directory of [trustedState, path.dirname(installRoot), installRoot, ledgerDir]) {
    assertAccountOwned(directory, user.uid, true);
  }
  assertAccountOwned(path.join(ledgerDir, 'slots.json'), user.uid, false);
}

function assertAccountOwned(file, uid, directory) {
  let stat = fs.lstatSync(file);
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || stat.uid !== uid || (stat.mode & 0o022)) {
    throw new Error('Managed browser gate requires account-owned protected storage.');
  }
}

function browserParent(operations, pid, table, host = os.hostname()) {
  let parent = parentLease(operations, { pid }, { table, host }).parent;
  if (parent?.state !== 'running' || parent.profile !== 'browser'
    || !parent.vector?.exclusive?.includes('browser:shared')
    || parent.label !== 'test gate browser') {
    throw new Error('Managed browser gate has no matching host browser operation.');
  }
  return parent;
}

function isAncestor(pid, ancestor, table) {
  let seen = new Set();
  let row = table.rows.get(pid);
  while (row && !seen.has(row.pid)) {
    if (row.pid === ancestor) return true;
    seen.add(row.pid);
    row = table.rows.get(row.ppid);
  }
  return false;
}

/**
 * Pin the verified installation while the browser gate runs its isolated children.
 * @param {{installRoot: string, withManagedLock: Function, tryFileLock: Function}} options
 * @param {() => Promise<number>} operation
 * @returns {Promise<number>}
 */
export async function withBrowserGateHandoff({
  installRoot,
  withManagedLock,
  tryFileLock,
}, operation) {
  let ledger = new OperationLedger();
  assertLedgerLocation(installRoot, ledger.dir);
  let table = readProcessTable();
  let parent = browserParent(ledger.read().operations, process.pid, table);
  let gate = table.rows.get(process.pid);
  if (!gate) throw new Error('Cannot identify the managed browser gate process.');
  let slotDirectory = browserSlotDirectory();
  let identity = {
    pid: gate.pid,
    startedAt: gate.startedAt,
    name: gate.name,
  };
  let pin = `browser-${process.pid}-${randomUUID()}.lock`;
  let release = await withManagedLock(async () => {
    let unlock = tryFileLock(path.join(installRoot, pin), {
      staleMs: Number.MAX_SAFE_INTEGER,
      expireLiveOwnerByAge: false,
      info: {
        browserGate: {
          leaseId: parent.leaseId,
          identity,
          slotDirectory,
        },
      },
    });
    if (!unlock) throw new Error('Cannot pin the managed browser installation.');
    return unlock;
  });
  let previous = process.env[HANDOFF];
  try {
    process.env[HANDOFF] = JSON.stringify({
      installRoot,
      ledgerDir: ledger.dir,
      leaseId: parent.leaseId,
      gate: identity,
      pin,
    });
    return await operation();
  } finally {
    if (previous === undefined) delete process.env[HANDOFF];
    else process.env[HANDOFF] = previous;
    let releaseSlot = tryFileLock(browserSlotPath(parent.leaseId, slotDirectory), {
      staleMs: Number.MAX_SAFE_INTEGER,
      expireLiveOwnerByAge: false,
    });
    if (releaseSlot) {
      try {
        release();
      } finally {
        releaseSlot();
      }
    }
  }
}

/**
 * @returns {boolean}
 */
export function browserGateRequested() {
  return isIsolationMode() && Boolean(process.env[HANDOFF]);
}

function validateHandoffPaths({
  installRoot,
  ledgerDir,
  gate,
  pin,
}) {
  if (!path.isAbsolute(installRoot) || path.basename(installRoot) !== 'playwright'
    || path.basename(path.dirname(installRoot)) !== 'managed-tools'
    || !path.isAbsolute(ledgerDir) || !/^browser-\d+-[\da-f-]{36}\.lock$/.test(pin)
    || !gate || !Number.isInteger(gate.pid) || !pin.startsWith(`browser-${gate.pid}-`)) {
    throw new Error('Invalid managed browser gate handoff.');
  }
  assertLedgerLocation(installRoot, ledgerDir);
}

/**
 * @param {{gate: object, leaseId: string}} handoff
 * @param {object} evidence
 * @returns {{leaseId: string, directory: string}}
 */
export function verifyBrowserGateProof({ gate, leaseId }, {
  holder,
  operations,
  table,
  pid,
  host,
}) {
  if (identityState(gate, table) !== 'alive' || !isAncestor(pid, gate.pid, table)) {
    throw new Error('Managed browser gate process is no longer the caller’s ancestor.');
  }
  if (holder.pid !== gate.pid || holder.host !== host || holder.browserGate?.leaseId !== leaseId
    || identityState(holder.browserGate?.identity, table) !== 'alive'
    || holder.browserGate.identity.pid !== gate.pid) {
    throw new Error('Managed browser gate pin does not attest this operation.');
  }
  let parent = browserParent(operations, pid, table, host);
  if (parent.leaseId !== leaseId || browserParent(operations, gate.pid, table, host).leaseId !== leaseId) {
    throw new Error('Managed browser gate does not own the enclosing operation.');
  }
  let directory = browserSlotDirectory();
  if (holder.browserGate.slotDirectory !== directory) {
    throw new Error('Managed browser gate does not use the canonical browser slot directory.');
  }
  return {
    leaseId,
    directory,
  };
}

function validateHandoffOwner({
  installRoot,
  ledgerDir,
  gate,
  pin,
  leaseId,
}) {
  let table = readProcessTable();
  for (let directory of [path.dirname(installRoot), installRoot, path.join(installRoot, 'active')]) {
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) {
      throw new Error('Managed browser gate requires canonical installation directories.');
    }
  }
  let pinPath = path.join(installRoot, pin);
  assertAccountOwned(pinPath, os.userInfo().uid, false);
  let holder = JSON.parse(fs.readFileSync(pinPath, 'utf8'));
  let operations = readLedgerFile(ledgerDir).operations;
  return verifyBrowserGateProof({
    gate,
    leaseId,
  }, {
    holder,
    operations,
    table,
    pid: process.pid,
    host: os.hostname(),
  });
}

function gateInstallationStatus(installRoot) {
  let active = path.join(installRoot, 'active');
  let status = createManagedPlaywrightStatus({
    installRoot,
    activeDir: active,
    removalMarker: path.join(installRoot, 'removal.pending'),
    platformSupport,
    readManifest: (root = active) => {
      let file = path.join(root, 'managed.json');
      let stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile() || fs.realpathSync(file) !== file) {
        throw new Error('Managed browser gate manifest is invalid.');
      }
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    },
    readManagedEnablement: root => {
      let settings = path.join(root, 'managed-settings.json');
      if (fs.lstatSync(settings, { throwIfNoEntry: false })) {
        assertAccountOwned(settings, os.userInfo().uid, false);
      }
      return readManagedEnablement(root);
    },
  }).status();
  if (!status.available || !status.browserExecutable) {
    throw new Error('Managed browser gate installation failed validation.');
  }
  return status;
}

/**
 * @returns {{
 *   installRoot: string,
 *   status: import('./types/managed-playwright.d.ts').ManagedPlaywrightStatus,
 *   slot: {leaseId: string, directory: string}
 * }}
 */
export function readBrowserGateHandoff() {
  if (!browserGateRequested()) throw new Error('No isolated managed browser gate is available.');
  let handoff = JSON.parse(process.env[HANDOFF]);
  validateHandoffPaths(handoff);
  let slot = validateHandoffOwner(handoff);
  return {
    installRoot: handoff.installRoot,
    slot,
    status: gateInstallationStatus(handoff.installRoot),
  };
}
