#!/usr/bin/env node
// Standalone macOS recovery entry. Its copied Node runtime and this file live outside both apps.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/**
 * @typedef {object} DesktopHandover
 * @property {string} id
 * @property {string} stateDir
 * @property {string} workDir
 * @property {string} bundle
 * @property {string} incomingBundle
 * @property {string} previousBundle
 * @property {string} failedBundle
 * @property {{pid: number, startedAt: number, name: string}} desktopProcess
 * @property {{pid: number, startedAt: number, name: string}|null} previousProcess
 * @property {string} previousCommit
 * @property {number} previousSchema
 * @property {string} previousDigest
 * @property {number} fromGeneration
 * @property {string} projectRoot
 * @property {{commit: string, version: string, releaseDir: string, appPath: string,
 *   notes: string, digest: string}} candidate
 * @property {string} commit
 * @property {string} version
 * @property {string} digest
 * @property {string} bundleDigest
 * @property {number} port
 * @property {number} healthTimeoutMs
 * @property {'draining'|'stop_desktop'|'snapshotting'|'replacing'|'candidate_starting'|
 *   'stop_for_restore'|'restoring_state'|'restoring'|'committed'|'rolled_back'|'cancelled'} phase
 * @property {number} [generation]
 * @property {number} [intakePausedAt]
 * @property {number} [intakePauseMs]
 * @property {number} [updatedAt]
 * @property {string|null} [detail]
 * @property {string} [reason]
 */

/** @param {string} stateDir @returns {string} */
export function handoverFile(stateDir) {
  return path.join(stateDir, 'runtime-continuity', 'desktop-handover.json');
}

/** @param {string} stateDir @returns {DesktopHandover|null} */
export function readHandover(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(handoverFile(stateDir), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** @param {string} file @param {object} value @returns {void} */
export function writeDurable(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let temporary = `${file}.${crypto.randomUUID()}.tmp`;
  let fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
  let dir = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}

/**
 * Hash names, link targets, modes and file contents without following links.
 * @param {string} root
 * @returns {string}
 */
export function treeDigest(root) {
  let hash = crypto.createHash('sha256');
  function visit(file, relative) {
    let stat = fs.lstatSync(file);
    hash.update(JSON.stringify([relative, stat.mode & 0o777, stat.isDirectory() ? 'dir'
      : stat.isSymbolicLink() ? 'link' : stat.isFile() ? 'file' : 'unsupported']));
    if (stat.isDirectory()) {
      for (let name of fs.readdirSync(file).sort()) visit(path.join(file, name), path.join(relative, name));
    } else if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify(fs.readlinkSync(file)));
    } else if (stat.isFile()) {
      hash.update(String(stat.size));
      let fd = fs.openSync(file, 'r');
      let buffer = Buffer.allocUnsafe(1024 * 1024);
      try {
        let count;
        while ((count = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
      } finally {
        fs.closeSync(fd);
      }
    } else {
      throw new Error(`Unsupported state entry ${file}`);
    }
  }
  visit(root, '');
  return hash.digest('hex');
}

function processMatches(identity) {
  if (!identity) throw new Error('Missing process identity.');
  let output;
  try {
    output = execFileSync('/bin/ps', ['-p', String(identity.pid), '-o', 'etime=', '-o', 'comm='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
  let match = /^(\S+)\s+(.+)$/.exec(output);
  if (!match) throw new Error('Cannot identify process.');
  let [days, clock] = match[1].includes('-') ? match[1].split('-') : ['0', match[1]];
  let seconds = clock.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
  let startedAt = Date.now() - (seconds + Number(days) * 86400) * 1000;
  return path.basename(match[2]) === identity.name && Math.abs(startedAt - identity.startedAt) <= 3000;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitStopped(identity, timeoutMs) {
  let deadline = Date.now() + timeoutMs;
  while (processMatches(identity)) {
    if (Date.now() >= deadline) throw new Error('The previous owner has not stopped.');
    await sleep(200);
  }
}

function entries(stateDir) {
  // Continuity owns the recovery artifacts and the monotonic generation fence.
  return fs.readdirSync(stateDir).filter(name => name !== 'runtime-continuity').sort();
}

// Recursive cp can create directories with the helper's umask instead of the source mode.
function copyStateTree(from, to) {
  let stat = fs.lstatSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { mode: 0o700 });
    for (let name of fs.readdirSync(from)) {
      copyStateTree(path.join(from, name), path.join(to, name));
    }
  } else if (stat.isFile()) {
    fs.cpSync(from, to, { preserveTimestamps: true, force: false, errorOnExist: true });
  } else {
    throw new Error(`Unsupported state entry ${from}`);
  }
  fs.chmodSync(to, stat.mode & 0o777);
}

function copyEntry(from, to) {
  copyStateTree(from, to);
  if (treeDigest(from) !== treeDigest(to)) throw new Error(`Copy differs: ${from}`);
  syncTree(to);
}

function syncTree(file) {
  let stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (let name of fs.readdirSync(file)) syncTree(path.join(file, name));
  }
  let fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncDirectory(dir) {
  let fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function snapshot(record) {
  let root = path.join(record.workDir, 'snapshot');
  if (fs.existsSync(root)) throw new Error('Snapshot already exists. Use offline recovery.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let manifest = {};
  for (let name of entries(record.stateDir)) {
    let from = path.join(record.stateDir, name);
    rejectStateLinks(from);
    copyEntry(from, path.join(root, name));
    manifest[name] = treeDigest(from);
  }
  syncDirectory(root);
  writeDurable(path.join(record.workDir, 'snapshot.json'), manifest);
  verifySnapshot(record);
}

function rejectStateLinks(file) {
  let stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) throw new Error(`State contains an external link: ${file}`);
  if (stat.isDirectory()) {
    for (let name of fs.readdirSync(file)) rejectStateLinks(path.join(file, name));
  }
}

function verifySnapshot(record) {
  let manifest = JSON.parse(fs.readFileSync(path.join(record.workDir, 'snapshot.json'), 'utf8'));
  for (let [name, digest] of Object.entries(manifest)) {
    if (name === 'runtime-continuity' || path.basename(name) !== name) throw new Error('Invalid snapshot entry.');
    if (treeDigest(path.join(record.workDir, 'snapshot', name)) !== digest) {
      throw new Error(`Damaged snapshot: ${name}`);
    }
  }
  return manifest;
}

function entryExists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function restoreState(record) {
  let manifest = verifySnapshot(record);
  // Each attempt preserves its displaced entries, including after an interrupted restore.
  let quarantine = path.join(record.workDir, `quarantine-${crypto.randomUUID()}`);
  fs.mkdirSync(quarantine, { recursive: true, mode: 0o700 });
  for (let name of new Set([...entries(record.stateDir), ...Object.keys(manifest)])) {
    let target = path.join(record.stateDir, name);
    let saved = path.join(quarantine, name);
    if (entryExists(target)) {
      if (manifest[name] && treeDigest(target) === manifest[name]) continue;
      if (entryExists(saved)) throw new Error(`Conflicting recovery entry: ${name}`);
      fs.renameSync(target, saved);
    }
    if (manifest[name]) {
      let temporary = path.join(record.workDir, `restore-${crypto.randomUUID()}`);
      copyEntry(path.join(record.workDir, 'snapshot', name), temporary);
      fs.renameSync(temporary, target);
    }
  }
  syncDirectory(record.stateDir);
}

function phase(record, next, detail = null) {
  record.phase = next;
  record.updatedAt = Date.now();
  if (['committed', 'rolled_back', 'cancelled'].includes(next) && record.intakePausedAt) {
    record.intakePauseMs = record.updatedAt - record.intakePausedAt;
  }
  record.detail = detail;
  writeDurable(handoverFile(record.stateDir), record);
}

async function launch(record) {
  let plist = path.join(record.bundle, 'Contents', 'Info.plist');
  let executable = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', plist],
    { encoding: 'utf8' }).trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(executable)) throw new Error('Invalid desktop executable.');
  let env = { ...process.env };
  env.PORTAL_DESKTOP_TRIAL = record.id;
  env.PORTAL_RUNTIME_GENERATION = String(record.generation);
  env.PORTAL_RUNTIME_ACTIVATION = record.id;
  let child = spawn(path.join(record.bundle, 'Contents', 'MacOS', executable), [
    '--portal-handover-state-dir', record.stateDir,
  ], { detached: true, stdio: 'ignore', env });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

function health(port) {
  return new Promise((resolve, reject) => {
    let request = http.get({ host: '127.0.0.1', port, path: '/api/runtime/continuity', timeout: 1500 },
      response => {
        let chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error);
          }
        });
      });
    request.on('timeout', () => request.destroy(new Error('Health timeout.')));
    request.on('error', reject);
  });
}

async function waitHealthy(record, commit) {
  let deadline = Date.now() + record.healthTimeoutMs;
  while (Date.now() < deadline) {
    try {
      let report = await health(record.port);
      let owner = generation(record.stateDir);
      let processIdentity = report.identity?.process;
      if (report.identity?.commit === commit && report.identity?.generation === record.generation
        && report.identity?.activationId === record.id && owner.generation === record.generation
        && owner.commit === commit && owner.activationId === record.id
        && Number.isSafeInteger(processIdentity?.pid) && processIdentity.pid > 1
        && Number.isFinite(processIdentity.startedAt) && typeof processIdentity.name === 'string'
        && owner.process?.pid === processIdentity.pid && owner.process.startedAt === processIdentity.startedAt
        && owner.process.name === processIdentity.name
        && report.health?.ok) return;
    } catch { /* The backend may still be starting. */ }
    await sleep(250);
  }
  throw new Error('Desktop health gate failed.');
}

function generation(stateDir) {
  let file = path.join(stateDir, 'runtime-continuity', 'generation.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function stopCurrent(record) {
  let current = generation(record.stateDir);
  if (current.process && processMatches(current.process)) {
    // The desktop must stop its own backend; never signal an unidentified process.
    throw new Error('Close the supervised desktop before offline recovery.');
  }
}

async function waitSupervisorStopped(record) {
  let file = path.join(record.stateDir, 'runtime-continuity', 'desktop-supervisor.lock');
  let pid = Number(fs.readFileSync(file, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Invalid supervisor identity.');
  let deadline = Date.now() + 30_000;
  while (true) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error('The desktop supervisor has not stopped.');
    await sleep(200);
  }
}

async function restore(record) {
  phase(record, 'stop_for_restore');
  await waitSupervisorStopped(record);
  // Rust exits the designated supervisor in this phase, including after a failed trial.
  let current = generation(record.stateDir);
  if (current.process) await waitStopped(current.process, 30_000);
  await stopCurrent(record);
  phase(record, 'restoring_state');
  restoreState(record);
  // Keep the generation monotonic while restoring the schema of the snapshot.
  let currentFile = path.join(record.stateDir, 'runtime-continuity', 'generation.json');
  let currentRecord = generation(record.stateDir);
  writeDurable(currentFile, { ...currentRecord, stateSchema: record.previousSchema });
  if (fs.existsSync(record.previousBundle)) {
    if (treeDigest(record.previousBundle) !== record.previousDigest) throw new Error('Previous app changed.');
    if (fs.existsSync(record.bundle)) fs.renameSync(record.bundle, record.failedBundle);
    fs.renameSync(record.previousBundle, record.bundle);
    syncDirectory(path.dirname(record.bundle));
  }
  if (treeDigest(record.bundle) !== record.previousDigest) throw new Error('Previous app is unavailable.');
  record.generation = generation(record.stateDir).generation + 1;
  phase(record, 'restoring');
  await launch(record);
  await waitHealthy(record, record.previousCommit);
  phase(record, 'rolled_back');
}

/**
 * Recover a stopped desktop or perform the approved handover.
 * @param {string} stateDir
 * @param {boolean} recover
 * @returns {Promise<void>}
 */
export async function runDesktopRecovery(stateDir, recover) {
  let record = readHandover(stateDir);
  if (!record || record.stateDir !== stateDir) throw new Error('No matching desktop handover.');
  if (['committed', 'rolled_back', 'cancelled'].includes(record.phase)) {
    throw new Error('The handover has already ended.');
  }
  let lock = path.join(record.workDir, 'helper.lock');
  let fd = fs.openSync(lock, 'wx', 0o600);
  fs.writeFileSync(fd, String(process.pid));
  fs.closeSync(fd);
  try {
    let current = readHandover(stateDir);
    if (!current || current.stateDir !== stateDir || current.id !== record.id || current.workDir !== record.workDir
      || ['committed', 'rolled_back', 'cancelled'].includes(current.phase)) {
      throw new Error('The handover changed before recovery acquired its lock.');
    }
    if (!recover && !['draining', 'stop_desktop'].includes(current.phase)) {
      throw new Error('The handover is already being processed.');
    }
    record = current;
    fs.writeFileSync(path.join(record.workDir, 'helper-ready'), String(process.pid), { mode: 0o600 });
    if (recover) {
      if (fs.existsSync(path.join(record.workDir, 'snapshot.json'))) {
        await restore(record);
      } else if (['draining', 'stop_desktop', 'snapshotting'].includes(record.phase)
        && !fs.existsSync(record.previousBundle) && treeDigest(record.bundle) === record.previousDigest) {
        phase(record, 'stop_for_restore');
        await waitSupervisorStopped(record);
        let current = generation(stateDir);
        if (current.process) await waitStopped(current.process, 30_000);
        record.generation = generation(stateDir).generation + 1;
        phase(record, 'restoring');
        await launch(record);
        await waitHealthy(record, record.previousCommit);
        phase(record, 'rolled_back');
      } else {
        throw new Error('No complete snapshot is available for recovery.');
      }
      return;
    }
    let deadline = Date.now() + 10_000;
    while (record.phase !== 'stop_desktop' && Date.now() < deadline) {
      if (record.phase === 'cancelled') return;
      await sleep(100);
      let current = readHandover(stateDir);
      if (!current || current.id !== record.id || current.workDir !== record.workDir) {
        throw new Error('The handover changed while waiting for desktop shutdown.');
      }
      record = current;
    }
    if (record.phase !== 'stop_desktop') throw new Error('Handover is not ready.');
    await waitStopped(record.desktopProcess, 30_000);
    await waitSupervisorStopped(record);
    let stopped = generation(stateDir);
    if (stopped.process) await waitStopped(stopped.process, 30_000);
    phase(record, 'snapshotting');
    try {
      if (stopped.generation !== record.fromGeneration) {
        throw new Error('The runtime restarted during the drain.');
      }
      snapshot(record);
      if (treeDigest(record.incomingBundle) !== record.bundleDigest) throw new Error('Staged app changed.');
      if (treeDigest(record.bundle) !== record.previousDigest) throw new Error('Previous app changed.');
      syncTree(record.incomingBundle);
      phase(record, 'replacing');
      fs.renameSync(record.bundle, record.previousBundle);
      fs.renameSync(record.incomingBundle, record.bundle);
      syncDirectory(path.dirname(record.bundle));
      record.generation = generation(stateDir).generation + 1;
      phase(record, 'candidate_starting');
      await launch(record);
      await waitHealthy(record, record.commit);
      phase(record, 'committed');
    } catch (error) {
      // The rename may have published committed before directory sync failed.
      // The healthy candidate may already be accepting work.
      if (record.phase === 'committed') {
        throw new Error('Commit durability is uncertain; automatic rollback was skipped.', { cause: error });
      }
      if (fs.existsSync(path.join(record.workDir, 'snapshot.json'))) {
        await restore(record);
      } else if (!fs.existsSync(record.previousBundle) && treeDigest(record.bundle) === record.previousDigest) {
        record.generation = generation(stateDir).generation + 1;
        phase(record, 'restoring', error.message);
        await launch(record);
        await waitHealthy(record, record.previousCommit);
        phase(record, 'rolled_back');
      }
      throw error;
    }
  } finally {
    fs.unlinkSync(lock);
  }
}
