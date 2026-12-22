// The improvement proposals of the permanent discussion card (src/node/server/routes/improvement-proposal-routes.js)
// and its comments. Each call resolves with the route's answer or rejects with the server's error text.

const PROPOSALS_ENDPOINT = '/api/workflow-board/proposals';

/**
 * @param {string} url
 * @param {{ body?: object, signal?: AbortSignal }} [options]
 */
async function request(url, { body, signal } = {}) {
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
  if (!response.ok || data.ok === false) throw new Error(data.error || data.failures?.[0]?.reason || `HTTP ${response.status}`);
  return data;
}

export const proposalsClient = {
  /**
   * @param {AbortSignal} [signal]
   */
  list: async (signal) => (await request(PROPOSALS_ENDPOINT, {
    signal,
  })).items,

  /**
   * One new task per item, for the exact revisions given.
   * @param {{ id: string, revision: number }[]} items
   */
  approve: async (items) => (await request(`${PROPOSALS_ENDPOINT}/approve`, {
    body: {
      items,
    },
  })).results,

  /**
   * @param {{ id: string, revision: number, decision: string }} input
   */
  decide: async (input) => (await request(`${PROPOSALS_ENDPOINT}/decide`, {
    body: input,
  })).results,

  /**
   * @param {string} cardId
   * @param {AbortSignal} [signal]
   */
  comments: async (cardId, signal) => (await request(`/api/workflow-board/cards/comments?${new URLSearchParams({
    cardId,
  })}`, {
    signal,
  })).comments,

  /**
   * @param {string} cardId
   * @param {string} body
   */
  comment: (cardId, body) => request('/api/workflow-board/cards/comment', {
    body: {
      cardId,
      body,
    },
  }),
};
