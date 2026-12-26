import path from 'node:path';

import { assertNoNestedManagedRoots } from './layout.js';

export const DEFAULT_LIFECYCLE_SETTINGS = Object.freeze({
  roots: [],
  overrides: [],
  retentionDays: 7,
  diskLimitBytes: 0,
  reconcileMinutes: 15,
});

/** When and how much the cleanup packs of the saved conversations. */
export const PACKING = Object.freeze({
  // Since the last line of a conversation.
  idleMs: 6 * 60 * 60 * 1000,
  // A pass begins no further conversation after this time or this much.
  passMs: 60_000,
  passBytes: 1024 ** 3,
});

const DEFAULT_ARCHIVE_HOURS = 24;

const ALLOWED_KEYS = new Set(Object.keys(DEFAULT_LIFECYCLE_SETTINGS));
const OVERRIDE_SCOPES = ['host', 'executor'];
const DAY_MS = 24 * 60 * 60 * 1000;

function absoluteRoot(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value.trim())) {
    throw new Error(`${label} must be an absolute path, got "${value}"`);
  }
  return path.resolve(value.trim());
}

function nonNegativeNumber(value, label) {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a number of zero or more, got "${value}"`);
  }
  return value;
}

/**
 * Validates the Portal setting. Paths and numbers only: an unknown key is refused so a credential can never
 * be stored here by accident.
 *
 * @param {unknown} raw
 * @returns {typeof DEFAULT_LIFECYCLE_SETTINGS}
 */
export function normalizeLifecycleSettings(raw) {
  let input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (let key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Unknown workspace lifecycle setting "${key}". Supported: ${[...ALLOWED_KEYS].join(', ')}`);
    }
  }
  let merged = { ...DEFAULT_LIFECYCLE_SETTINGS, ...input };
  let roots = (Array.isArray(merged.roots) ? merged.roots : []).map(root => absoluteRoot(root, 'Projects root'));
  let overrides = (Array.isArray(merged.overrides) ? merged.overrides : []).map(override => {
    if (!OVERRIDE_SCOPES.includes(override?.scope)) {
      throw new Error(`Override scope must be one of ${OVERRIDE_SCOPES.join(', ')}, got "${override?.scope}"`);
    }
    if (!override.id || typeof override.id !== 'string') {
      throw new Error(`Override for scope "${override.scope}" needs an id`);
    }
    return { scope: override.scope, id: override.id, root: absoluteRoot(override.root, 'Override root') };
  });
  assertNoNestedManagedRoots([...roots, ...overrides.map(override => override.root)]);
  return {
    roots: [...new Set(roots)],
    overrides,
    retentionDays: nonNegativeNumber(merged.retentionDays, 'Retention days'),
    diskLimitBytes: nonNegativeNumber(merged.diskLimitBytes, 'Disk limit'),
    reconcileMinutes: Math.max(1, nonNegativeNumber(merged.reconcileMinutes, 'Reconcile minutes')),
  };
}

/**
 * Whether saved conversations of finished cards are packed. The switch `conversationArchive` is a Portal setting of its
 * own, beside the lifecycle setting: an earlier version refuses a lifecycle setting with a key it does not know, and
 * with it the workspace roots. Without the switch, packing is on where the cleanup is, once a root is configured.
 *
 * @param {{ conversationArchive?: unknown, workspaceLifecycle?: unknown }} portalSettings
 * @returns {boolean}
 */
export function archivesConversations({ conversationArchive, workspaceLifecycle }) {
  if (typeof conversationArchive === 'boolean') return conversationArchive;
  let { roots, overrides } = normalizeLifecycleSettings(workspaceLifecycle);
  return roots.length > 0 || overrides.length > 0;
}

function isArchiveHours(value) {
  return value === null || (Number.isFinite(value) && value >= 1);
}

/**
 * How long after the end of the work a packed conversation is kept: the Portal setting `conversationArchiveHours`.
 *
 * @param {{ conversationArchiveHours?: unknown }} portalSettings
 * @returns {number|null} null: for good, as with a value that is not valid
 */
export function conversationArchiveHours({ conversationArchiveHours: hours = DEFAULT_ARCHIVE_HOURS }) {
  return isArchiveHours(hours) ? hours : null;
}

/**
 * Splits what a client sends into the Portal settings to store. What is not named is left as it is; `null` clears
 * the switch, and as the number of hours it keeps packed conversations for good.
 *
 * @param {Record<string, unknown>} body
 * @returns {{ workspaceLifecycle: ReturnType<typeof normalizeLifecycleSettings>, conversationArchive?: boolean|null, conversationArchiveHours?: number|null }}
 */
export function lifecycleSettingsUpdate({ conversationArchive, conversationArchiveHours: hours, ...lifecycle }) {
  if (conversationArchive !== undefined && conversationArchive !== null && typeof conversationArchive !== 'boolean') {
    throw new Error(`Conversation archive must be true, false or null, got "${conversationArchive}"`);
  }
  if (hours !== undefined && !isArchiveHours(hours)) {
    throw new Error(`Conversation archive hours must be a number of one or more, or null, got "${hours}"`);
  }
  return {
    workspaceLifecycle: normalizeLifecycleSettings(lifecycle),
    ...(conversationArchive === undefined ? {} : { conversationArchive }),
    ...(hours === undefined ? {} : { conversationArchiveHours: hours }),
  };
}

/**
 * @param {typeof DEFAULT_LIFECYCLE_SETTINGS} settings
 * @returns {number}
 */
export function retentionMs(settings) {
  return settings.retentionDays * DAY_MS;
}

/**
 * The roots the exclusion predicate needs, read tolerantly: a malformed saved setting must not make
 * project discovery fail, so it falls back to the name-based exclusion of the managed folder.
 *
 * @param {{ getSettings: () => { workspaceLifecycle?: unknown } }} stateGraph
 * @returns {{ roots: string[], overrides: { root: string }[] }}
 */
export function readScanSettings(stateGraph) {
  try {
    let { roots, overrides } = normalizeLifecycleSettings(stateGraph.getSettings().workspaceLifecycle);
    return { roots, overrides };
  } catch {
    return { roots: [], overrides: [] };
  }
}

/**
 * The configured workspace root for a repository: the one that contains it, else the first one.
 *
 * @param {{ getSettings: () => { workspaceLifecycle?: unknown } }} stateGraph
 * @param {string} repoRoot
 * @returns {string|null} null when no root is configured
 */
export function workspaceRootFor(stateGraph, repoRoot) {
  let { roots } = readScanSettings(stateGraph);
  let repo = path.resolve(repoRoot);
  let containing = roots.filter(root => repo.startsWith(root + path.sep)).sort((a, b) => b.length - a.length)[0];
  return containing ?? roots[0] ?? null;
}
