import { state as dashState } from '../dashboard-state.js';

/**
 * @param {string | null} id
 * @returns {{ id: string, name: string, color?: string, path?: string, teamMemoryKey?: string | null, tab?: { pinned?: boolean } } | null}
 */
export function projectById(id) {
  return dashState.projectHistory?.find(project => project.id === id) ?? null;
}

/**
 * The registered display name of a project, or its id when the project is unknown.
 * @param {string} id
 * @returns {string}
 */
export function projectName(id) {
  if (!id) return '';
  return projectById(id)?.name || id;
}
