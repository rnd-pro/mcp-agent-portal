// Readable settings history for the Settings panel: numbered versions that stay distinct within one second,
// where each version came from (recorded for restores, otherwise inferred from the settings it changed),
// and the consequences of restoring one. Values of secret-like settings are never included: the rollback
// preview (Agent Pool src/isolation/safe-json-file.js) already replaces them with a marker.

const SOURCE_PREFIXES = [
  {
    prefix: 'agentPortal.hostResources',
    kind: 'operation-profiles',
  },
  {
    prefix: 'agentPortal.capabilities',
    kind: 'capabilities',
  },
  {
    prefix: 'agentPortal.providers',
    kind: 'resource-policy',
  },
  {
    prefix: 'agentPortal.modelRouting',
    kind: 'resource-policy',
  },
  {
    prefix: 'plugins.',
    kind: 'plugins',
  },
  {
    prefix: 'mcpServers.',
    kind: 'mcp-servers',
  },
  {
    prefix: 'projects',
    kind: 'projects',
  },
  {
    prefix: 'activeProjectIds',
    kind: 'projects',
  },
];

/**
 * @param {string} keyPath
 * @returns {string}
 */
function areaOf(keyPath) {
  return SOURCE_PREFIXES.find(item => keyPath === item.prefix || keyPath.startsWith(item.prefix.endsWith('.') ? item.prefix : `${item.prefix}.`))?.kind ?? 'other';
}

/**
 * Where a saved version came from: a restore is recorded as such; any other save is described by the areas
 * of the settings it changed, marked as inferred.
 * @param {{reason?: string, changed?: Array<{path: string, change: string}>} | undefined} entry
 * @returns {{kind: string, areas: string[], inferred: boolean} | null}
 */
export function versionSource(entry) {
  if (!entry) return null;
  if (/rollback/i.test(entry.reason ?? '')) {
    return {
      kind: 'restore',
      areas: [],
      inferred: false,
    };
  }
  let areas = [...new Set((entry.changed ?? []).map(item => areaOf(item.path)))];
  return {
    kind: areas.length === 1 ? areas[0] : 'settings',
    areas,
    inferred: true,
  };
}

/**
 * @param {string} revision
 * @param {object[]} history
 * @returns {object|undefined} the save that produced this content
 */
function savedBy(revision, history) {
  if (!revision) return undefined;
  return history.findLast(entry => typeof entry.to === 'string' && entry.to.startsWith(revision));
}

/**
 * Numbered versions, newest first: version N is the Nth saved state still kept. Each names its save time with
 * milliseconds, its revision, its source and the save that replaced it.
 * @param {{revision: string|null, backups: Array<{id: string, createdAt: number, revision: string|null}>, history: object[]}} listing
 */
export function describeVersions({ revision, backups, history }) {
  let current = savedBy(revision, history);
  let versions = backups.map((backup, index) => {
    let source = savedBy(backup.revision, history);
    let replacedBy = history.find(entry => entry.backupId === backup.id);
    return {
      id: backup.id,
      number: backups.length - index,
      createdAt: backup.createdAt,
      revision: backup.revision,
      savedAt: source ? Date.parse(source.at) : null,
      source: versionSource(source),
      changedCount: source?.changed?.length ?? null,
      replacedAt: replacedBy ? Date.parse(replacedBy.at) : null,
      replacedBySource: versionSource(replacedBy),
    };
  });
  return {
    current: {
      revision,
      savedAt: current ? Date.parse(current.at) : null,
      source: versionSource(current),
    },
    versions,
  };
}

/**
 * What restoring a version does, in readable terms: MCP servers removed, added or changed, secret values
 * replaced (never shown), projects, plugins and editor areas changed.
 * @param {Array<{path: string, change: string, secret?: boolean, currentKeys?: string[]|null, restoredKeys?: string[]|null}>} changes
 * @returns {Array<{kind: string, subject: string}>}
 */
export function restoreConsequences(changes) {
  let seen = new Set();
  let consequences = [];
  let add = (kind, subject) => {
    let key = `${kind}:${subject}`;
    if (seen.has(key)) return;
    seen.add(key);
    consequences.push({
      kind,
      subject,
    });
  };
  for (let item of changes) {
    let parts = item.path.split('.');
    if (parts[0] === 'mcpServers' && parts.length === 2) {
      // The preview compares the current settings with the version: `removed` is in the current settings only.
      add(item.change === 'removed' ? 'removes-mcp-server' : item.change === 'added' ? 'adds-mcp-server' : 'changes-mcp-server', parts[1]);
    } else if (parts[0] === 'mcpServers' && parts.length > 2) {
      add('changes-mcp-server', parts[1]);
    }
    if (item.secret) add('replaces-secret', item.path);
    else if (parts[0] !== 'mcpServers') add(`changes-${areaOf(item.path)}`, areaOf(item.path) === 'other' ? item.path : parts.slice(0, 2).join('.'));
  }
  return consequences;
}
