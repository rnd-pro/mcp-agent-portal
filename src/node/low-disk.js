// The low disk space warning. Agent Pool's host signals measure the free space; this only decides when it is
// low, and holds nothing back: the disk reserve of the host settings does that for operations.
import { readHostSignals } from '../../packages/agent-pool-mcp/src/operations/host-signals.js';
import { BUILT_IN_HOST_POLICY, resolveHostResourcesPolicy } from '../../packages/agent-pool-mcp/src/operations/profiles.js';
import { readConfig } from './config-store.js';

const SAMPLE_MS = 60_000;
// The warning ends only this far above the threshold, so free space that moves around it is one episode.
const CLEAR_RATIO = 1.2;

/**
 * @param {Record<string, any>} [hostResources]
 * @returns {string|null} why the configured threshold cannot be used
 */
export function lowDiskSettingError(hostResources) {
  let configured = hostResources?.lowDiskWarningMb;
  if (configured === undefined || (Number.isFinite(configured) && configured >= 0)) return null;
  return 'agentPortal.hostResources.lowDiskWarningMb must be a number of MB from 0; 0 turns the warning off';
}

/**
 * The free space below which the Portal warns: `agentPortal.hostResources.lowDiskWarningMb`, else one and a half
 * times the disk reserve (15 GB by default, also without a reserve), so the warning comes before operations wait.
 * Only a `lowDiskWarningMb` of 0 turns it off.
 * @param {Record<string, any>} [hostResources]
 * @returns {number}
 */
export function lowDiskThresholdMb(hostResources) {
  let configured = hostResources?.lowDiskWarningMb;
  if (configured !== undefined && !lowDiskSettingError(hostResources)) return configured;
  return (resolveHostResourcesPolicy(hostResources).reserve.diskMb || BUILT_IN_HOST_POLICY.reserve.diskMb) * 1.5;
}

function readDiskFreeMb() {
  // Without a platform no command is started; the disk reading needs none.
  return readHostSignals({ platform: 'none' }).disk.freeMb.value;
}

/**
 * @param {object} [options]
 * @param {() => number|null|undefined} [options.readFreeMb]
 * @param {() => number} [options.readThresholdMb]
 * @param {() => number} [options.now]
 * @returns {{ current: () => { freeGb: number, since: number }|null, follow: (listener: () => void) => () => void }}
 */
export function createLowDiskWatch({
  readFreeMb = readDiskFreeMb,
  readThresholdMb = () => lowDiskThresholdMb(readConfig().agentPortal?.hostResources),
  now = () => Date.now(),
} = {}) {
  let low = null;
  let sampledAt = -Infinity;
  let listeners = new Set();
  let timer;

  function sample() {
    sampledAt = now();
    let freeMb;
    let thresholdMb;
    try {
      freeMb = readFreeMb();
      thresholdMb = readThresholdMb();
    } catch {
      return;
    }
    // A missing reading neither starts nor ends a warning.
    if (!Number.isFinite(freeMb)) return;
    let isLow = freeMb < thresholdMb * (low ? CLEAR_RATIO : 1);
    let freeGb = Math.floor(freeMb / 1024);
    if (isLow === Boolean(low) && (!low || low.freeGb === freeGb)) return;
    low = isLow ? { freeGb, since: low?.since ?? sampledAt } : null;
    for (let listener of [...listeners]) listener();
  }

  function current() {
    if (now() - sampledAt >= SAMPLE_MS) sample();
    return low;
  }

  return {
    current,
    // The disk is sampled in the background only while somebody follows it.
    follow(listener) {
      let entry = () => listener();
      listeners.add(entry);
      if (!timer) {
        timer = setInterval(sample, SAMPLE_MS);
        timer.unref();
      }
      return () => {
        listeners.delete(entry);
        if (listeners.size) return;
        clearInterval(timer);
        timer = null;
      };
    },
  };
}

export const lowDiskWatch = createLowDiskWatch();
