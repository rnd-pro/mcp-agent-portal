import { state as dashState } from '../dashboard-state.js';

/**
 * The registered display name of a project, or its id when the project is unknown.
 * @param {string} id
 * @returns {string}
 */
export function projectName(id) {
  if (!id) return '';
  return (dashState.projectHistory || []).find((project) => project.id === id)?.name || id;
}
