import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isProcessAlive, killProcessTree } from '../ops/process.js';

let FILE_PATTERN = /^backend-(\d+)\.json$/;
let START_TOLERANCE_MS = 5000;
let KILL_AFTER_MS = 3000;

/**
 * @typedef {Object} ServerProcessEntry
 * @property {string} name
 * @property {number} pid
 * @property {number} startedAt
 */

/**
 * Records the MCP server process groups one backend started. MCP servers run detached, in their own
 * process groups, and some keep running after their stdin closes; when the backend dies without
 * cleaning up (a crash or SIGKILL), the next backend stops them with stopOrphanedServers().
 */
export class ServerProcessRegistry {
  /** @type {Map<number, ServerProcessEntry>} */
  #entries = new Map();

  /**
   * @param {string} dir
   * @param {number} [ownerPid]
   */
  constructor(dir, ownerPid = process.pid) {
    this.dir = dir;
    this.file = path.join(dir, `backend-${ownerPid}.json`);
  }

  /**
   * @param {string} name
   * @param {number | undefined} pid
   */
  add(name, pid) {
    if (!Number.isInteger(pid)) return;
    this.#entries.set(pid, {
      name,
      pid,
      startedAt: Date.now(),
    });
    this.#write();
  }

  /**
   * @param {number | undefined} pid
   */
  remove(pid) {
    if (!this.#entries.delete(pid)) return;
    this.#write();
  }

  #write() {
    try {
      if (!this.#entries.size) {
        fs.rmSync(this.file, { force: true });
        return;
      }
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify([...this.#entries.values()], null, 2));
    } catch (error) {
      console.error(`[mcp-proxy] cannot record MCP server processes: ${error.message}`);
    }
  }
}

/**
 * Stops the MCP server process groups recorded by backends that are no longer running: SIGTERM, then
 * SIGKILL for a group still running after killAfterMs (a server busy in synchronous work never runs
 * its SIGTERM handler). A recorded pid is signalled only while its process start time still matches
 * the record, so a pid the system has since reused is left alone.
 * @param {string} dir
 * @param {Object} [options]
 * @param {number} [options.ownerPid]
 * @param {number} [options.killAfterMs]
 * @param {(pid: number) => boolean} [options.isAlive]
 * @param {(pid: number) => number | null} [options.readStartedAt]
 * @param {(pid: number, signal?: NodeJS.Signals) => boolean} [options.stop]
 * @returns {ServerProcessEntry[]} The stopped servers.
 */
export function stopOrphanedServers(dir, options = {}) {
  let {
    ownerPid = process.pid,
    killAfterMs = KILL_AFTER_MS,
    isAlive = isProcessAlive,
    readStartedAt = readProcessStartedAt,
    stop = killProcessTree,
  } = options;
  let isSameProcess = (entry) => {
    let startedAt = isAlive(entry.pid) ? readStartedAt(entry.pid) : null;
    return startedAt !== null && Math.abs(startedAt - entry.startedAt) <= START_TOLERANCE_MS;
  };
  let stopped = [];
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return stopped;
  }
  for (let file of files) {
    let owner = Number(FILE_PATTERN.exec(file)?.[1]);
    if (!owner || owner === ownerPid || isAlive(owner)) continue;
    let filePath = path.join(dir, file);
    for (let entry of readEntries(filePath)) {
      if (!isSameProcess(entry) || !stop(entry.pid, 'SIGTERM')) continue;
      stopped.push(entry);
    }
    fs.rmSync(filePath, { force: true });
  }
  if (stopped.length) {
    setTimeout(() => {
      for (let entry of stopped) {
        if (isSameProcess(entry)) stop(entry.pid, 'SIGKILL');
      }
    }, killAfterMs).unref();
  }
  return stopped;
}

/**
 * @param {string} filePath
 * @returns {ServerProcessEntry[]}
 */
function readEntries(filePath) {
  try {
    let entries = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(entries) ? entries.filter((entry) => Number.isInteger(entry?.pid)) : [];
  } catch {
    return [];
  }
}

/**
 * Process start time from `ps -o etime=` ([[dd-]hh:]mm:ss), which macOS and Linux both support.
 * @param {number} pid
 * @returns {number | null}
 */
export function readProcessStartedAt(pid) {
  if (process.platform === 'win32') return null;
  try {
    let elapsed = execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    let [days, clock] = elapsed.includes('-') ? elapsed.split('-') : ['0', elapsed];
    let seconds = clock.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
    seconds += Number(days) * 86400;
    return Number.isFinite(seconds) ? Date.now() - seconds * 1000 : null;
  } catch {
    return null;
  }
}
