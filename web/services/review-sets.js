// The review routes of the Portal server (src/node/server/routes/review-routes.js). Each call resolves with the
// route's result or rejects with the server's error text.

/**
 * @param {string} route
 * @param {{ query?: Record<string, string>, body?: object, signal?: AbortSignal }} [options]
 */
async function request(route, { query, body, signal } = {}) {
  let url = query ? `${route}?${new URLSearchParams(query)}` : route;
  let response = await fetch(url, body ? {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  } : {
    signal,
  });
  let data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  return data.result;
}

/**
 * @param {string} id review set id
 * @param {string} route
 * @param {object} [fields]
 */
function change(id, route, fields = {}) {
  return request(route, {
    body: {
      id,
      ...fields,
    },
  });
}

export const reviewClient = {
  openForCard: (cardId) => request('/api/review/sets', {
    body: {
      cardId,
    },
  }),
  listForCard: (cardId) => request('/api/review/sets', {
    query: {
      cardId,
    },
  }),
  describe: (id, signal) => request('/api/review/set', {
    query: {
      id,
    },
    signal,
  }),
  diff: (id, { entry, path, commit }, signal) => request('/api/review/diff', {
    query: {
      id,
      entry,
      path,
      ...(commit ? {
        commit,
      } : {}),
    },
    signal,
  }),
  setViewed: (id, fields) => change(id, '/api/review/viewed', fields),
  setCommit: (id, fields) => change(id, '/api/review/commit', fields),
  setHead: (id, fields) => change(id, '/api/review/head', fields),
  addComment: (id, fields) => change(id, '/api/review/comment', fields),
  resolveComment: (id, commentId) => change(id, '/api/review/comment/resolve', {
    commentId,
  }),
  removeComment: (id, commentId) => change(id, '/api/review/comment/remove', {
    commentId,
  }),
  preview: (id, decision) => change(id, '/api/review/preview', {
    decision,
  }),
  submit: (id, decision) => change(id, '/api/review/submit', {
    decision,
  }),
  retry: (id, round) => change(id, '/api/review/retry', {
    round,
  }),
};
