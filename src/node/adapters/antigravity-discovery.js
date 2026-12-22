import childProcess from 'node:child_process';
import { isIsolationMode } from '../../../packages/agent-pool-mcp/src/isolation/path-guard.js';

const CACHE_TTL_MS = 30000;
const DISCOVERY_TIMEOUT_MS = 10000;
const MODEL_LINE_RE = /^([a-z0-9][a-z0-9._:/-]*)(?:\s{2,}(.+)|\s+(.+))?$/i;

let cachedModels = null;
let lastFetchTime = 0;
let activeRefresh = null;
let discoveryState = { status: 'stale', error: null, timestamp: 0 };

/**
 * Parse `agy models` table output (`<slug>   <Display Name>`) into structured model records.
 *
 * @param {string} stdout
 * @returns {Array<{ id: string, displayName: string }>}
 */
export function parseAntigravityModelsOutput(stdout) {
  let seen = new Set();
  let models = [];
  for (let rawLine of String(stdout ?? '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('INFO') || line.startsWith('WARN') || line.startsWith('ERROR')) continue;
    if (/^[-=]+$/.test(line) || /^(?:MODEL|SLUG)\s+/i.test(line)) continue;
    let match = MODEL_LINE_RE.exec(line);
    if (!match) continue;
    let id = match[1].trim();
    if (!id || seen.has(id)) continue;
    let displayName = (match[2] ?? match[3] ?? '').trim() || id;
    seen.add(id);
    models.push({ id, displayName });
  }
  return models;
}

function cloneModels(models) {
  return models.map(model => ({ ...model }));
}

function queryAntigravityModels() {
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      'agy',
      ['models'],
      {
        env: { ...process.env, TERM: 'dumb', CI: '1' },
        timeout: DISCOVERY_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          let detail = typeof stderr === 'string' && stderr.trim() ? `: ${stderr.trim()}` : '';
          reject(new Error(`Antigravity model discovery failed${detail || `: ${error.message}`}. Verify that Antigravity CLI (agy) is installed and signed in.`));
          return;
        }
        resolve(parseAntigravityModelsOutput(stdout));
      },
    );
  });
}

function startRefresh() {
  if (activeRefresh) return activeRefresh;
  discoveryState = { status: 'refreshing', error: discoveryState.error, timestamp: discoveryState.timestamp };
  let refresh;
  refresh = queryAntigravityModels()
    .then(models => {
      cachedModels = models;
      lastFetchTime = Date.now();
      discoveryState = { status: 'ready', error: null, timestamp: lastFetchTime };
      return models;
    })
    .catch(error => {
      discoveryState = {
        status: cachedModels ? 'stale' : 'error',
        error: error.message,
        timestamp: Date.now(),
      };
      throw error;
    })
    .finally(() => {
      if (activeRefresh === refresh) activeRefresh = null;
    });
  activeRefresh = refresh;
  return refresh;
}

/**
 * Discover Antigravity CLI models (`agy models`), respecting isolation mode and cache TTL.
 *
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<Array<{ id: string, displayName: string }>>}
 */
export async function discoverAntigravityModels({ force = false } = {}) {
  if (isIsolationMode()) return cloneModels(cachedModels || []);

  let age = Date.now() - lastFetchTime;
  if (!force && cachedModels && age < CACHE_TTL_MS) {
    return cloneModels(cachedModels);
  }

  if (activeRefresh) {
    if (!force && cachedModels) return cloneModels(cachedModels);
    await activeRefresh;
    return cloneModels(cachedModels || []);
  }

  if (!force && cachedModels) {
    startRefresh().catch(() => {});
    return cloneModels(cachedModels);
  }

  await startRefresh();
  return cloneModels(cachedModels || []);
}

export function getCachedAntigravityModels() {
  return cloneModels(cachedModels || []);
}

export function getAntigravityDiscoveryStatus() {
  if (activeRefresh) {
    return { ...discoveryState, status: 'refreshing' };
  }
  if (cachedModels && Date.now() - lastFetchTime >= CACHE_TTL_MS) {
    return { ...discoveryState, status: 'stale' };
  }
  return { ...discoveryState };
}

export function clearAntigravityDiscoveryCache() {
  cachedModels = null;
  lastFetchTime = 0;
  activeRefresh = null;
  discoveryState = { status: 'stale', error: null, timestamp: 0 };
}
