/** @typedef {import('../../types/artifacts.d.ts').ListedArtifact} ListedArtifact */

/**
 * @param {{ projectId?: string, cardId?: string }} filter
 * @param {AbortSignal} [signal]
 * @returns {Promise<ListedArtifact[]>}
 */
export async function listArtifacts(filter, signal) {
  let response = await fetch(`/api/artifacts?${new URLSearchParams(filter)}`, {
    signal,
  });
  let data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data.artifacts;
}

/**
 * @param {ListedArtifact} artifact a file of the list
 * @returns {string}
 */
export function artifactContentUrl({ cardId, id }) {
  return `/api/artifacts/content?${new URLSearchParams({
    cardId,
    id,
  })}`;
}
