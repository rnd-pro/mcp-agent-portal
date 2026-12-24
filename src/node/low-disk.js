// The low disk space warning. Agent Pool's host signals measure the free space; this only decides when it is
// low, and holds nothing back: the disk reserve of the host settings does that for operations.
import { BUILT_IN_HOST_POLICY, resolveHostResourcesPolicy } from '../../packages/agent-pool-mcp/src/operations/profiles.js';
import { readConfig } from './config-store.js';
import { runtimeSnapshot } from './runtime-snapshot/index.js';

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

/**
 * @param {object} [options]
 * @param {() => number|null|undefined} [options.readFreeMb] the free space of the last runtime snapshot reading
 * @param {() => number} [options.readThresholdMb]
 * @param {() => number} [options.now]
 * @param {(listener: () => void) => () => void} [options.subscribe] the runtime snapshot's 60-second check
 * @returns {{ current: () => { freeGb: number, since: number }|null, follow: (listener: () => void) => () => void }}
 */
export function createLowDiskWatch({
  readFreeMb = () => runtimeSnapshot.diskFreeMb(),
  readThresholdMb = () => lowDiskThresholdMb(readConfig().agentPortal?.hostResources),
  now = () => Date.now(),
  subscribe = listener => runtimeSnapshot.subscribe(listener),
} = {}) {
  let low = null;
  let sampledAt = -Infinity;
  let listeners = new Set();
  let unsubscribe = null;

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
    // Followers are told about changes at the runtime snapshot's check; no timer of its own runs here.
    follow(listener) {
      let entry = () => listener();
      listeners.add(entry);
      unsubscribe ??= subscribe(() => sample());
      return () => {
        listeners.delete(entry);
        if (listeners.size) return;
        unsubscribe?.();
        unsubscribe = null;
      };
    },
  };
}

export const lowDiskWatch = createLowDiskWatch();
