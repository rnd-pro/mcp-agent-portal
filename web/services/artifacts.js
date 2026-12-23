/** @typedef {import('../../types/artifacts.d.ts').ListedArtifact} ListedArtifact */

/** @type {WeakMap<ListedArtifact[], string>} */
let etags = new WeakMap();

/**
 * @param {{ projectId?: string, cardId?: string }} filter
 * @param {AbortSignal} [signal]
 * @param {ListedArtifact[]} [known] the last answer for this filter
 * @returns {Promise<ListedArtifact[]>} `known` itself when nothing has changed
 */
export async function listArtifacts(filter, signal, known) {
  let etag = known && etags.get(known);
  let response = await fetch(`/api/artifacts?${new URLSearchParams(filter)}`, {
    signal,
    ...(etag ? {
      headers: {
        'If-None-Match': etag,
      },
    } : {}),
  });
  if (known && response.status === 304) return known;
  let data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`);
  etags.set(data.artifacts, response.headers.get('etag') ?? '');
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
