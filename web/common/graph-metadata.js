import { normalizeProjectGraphMetadata } from 'symbiote-ui/graph';
import { getJson } from './http.js';
import { createLatest } from './request-scope.js';

// The graph and its stories panel open together; one request serves both while it is pending.
const metadataRequests = createLatest();

/**
 * @param {string | null} projectId
 * @returns {string}
 */
export function projectGraphMetadataUrl(projectId) {
  return projectId ? `/api/project-graph-metadata?projectId=${encodeURIComponent(projectId)}` : '/api/project-graph-metadata';
}

/**
 * Loads the graph metadata of a project; every caller gets its own normalized copy.
 * @param {string | null} projectId
 * @returns {Promise<ReturnType<typeof normalizeProjectGraphMetadata>>}
 */
export async function loadProjectGraphMetadata(projectId) {
  let data = await metadataRequests.run({
    project: projectId || 'global',
    tab: 'graph',
    panel: 'graph-metadata',
    operation: 'load',
  }, () => getJson(projectGraphMetadataUrl(projectId)));
  return normalizeProjectGraphMetadata(data?.metadata || {});
}
