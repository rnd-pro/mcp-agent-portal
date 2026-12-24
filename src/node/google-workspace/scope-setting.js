import { idList } from './linked-files.js';

function grantOf(entry = {}) {
  return {
    files: idList(entry.allow?.files),
    folders: idList(entry.allow?.folders),
    write: idList(entry.write),
  };
}

/**
 * The scope setting with unknown parts dropped.
 * @param {any} config
 * @param {object} [options]
 * @param {string[]} [options.trackerIds] spreadsheet ids of the configured task trackers
 */
export function normalizeAgentScope(config = {}, { trackerIds = [] } = {}) {
  let deny = new Set(idList(config?.deny?.files));
  if (config?.deny?.trackerSources !== false) {
    for (let id of trackerIds) deny.add(id);
  }
  let byKey = (map) => Object.fromEntries(Object.entries(map && typeof map === 'object' ? map : {})
    .map(([key, entry]) => [
      key,
      grantOf(entry),
    ]));
  return {
    enabled: config?.enabled === true,
    deny,
    allow: grantOf({
      allow: config?.allow,
    }),
    roles: byKey(config?.roles),
    projects: byKey(config?.projects),
    revisionGuard: config?.revisionGuard !== false,
  };
}
