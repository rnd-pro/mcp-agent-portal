/**
 * HTTP client for a model pool gateway (OpenAI-compatible, tenant bearer).
 */

const PROVENANCE_HEADERS = {
  id: 'x-workspace-provenance-id',
  routeProvider: 'x-workspace-route-provider',
  routeModel: 'x-workspace-route-model',
  attempts: 'x-workspace-attempts',
  fallback: 'x-workspace-fallback',
};

export class GatewayError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, provenance?: object|null }} [details]
   */
  constructor(message, { status = 0, code = 'gateway_error', provenance = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.provenance = provenance;
  }
}

/**
 * @param {Headers} headers
 * @returns {Record<string, string|null>}
 */
function provenanceOf(headers) {
  return Object.fromEntries(Object.entries(PROVENANCE_HEADERS).map(([key, name]) => [
    key,
    headers.get(name),
  ]));
}

/**
 * @param {object} options
 * @param {string} options.url gateway root, e.g. http://127.0.0.1:4120
 * @param {() => string|null} options.getToken tenant bearer token
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createGatewayClient({ url, getToken, fetchImpl = globalThis.fetch }) {
  let root = url.replace(/\/+$/, '');

  async function request(path, { method = 'GET', body, timeoutMs = 10_000, auth = true } = {}) {
    let headers = {
      accept: 'application/json',
    };
    if (auth) {
      let token = getToken();
      if (!token) throw new GatewayError('the model pool tenant token is not configured', { code: 'token_missing' });
      headers.authorization = `Bearer ${token}`;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      let code = error?.name === 'TimeoutError' ? 'timeout' : 'unreachable';
      throw new GatewayError(`model pool gateway ${code} at ${root}`, { code });
    }
    let text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // a non-JSON answer is reported by status below
    }
    let provenance = provenanceOf(response.headers);
    if (!response.ok) {
      throw new GatewayError(json?.error?.message || `model pool gateway answered HTTP ${response.status}`, {
        status: response.status,
        code: json?.error?.code || 'http_error',
        provenance,
      });
    }
    return {
      json,
      provenance,
    };
  }

  return {
    url: root,

    async health() {
      return (await request('/healthz', {
        auth: false,
        timeoutMs: 2_000,
      })).json;
    },

    /**
     * The tenant's virtual models, with pool metadata for pool models.
     * @returns {Promise<Array<{ id: string, pool?: { tools: boolean|null, contextLength: number|null, maxOutputTokens: number|null } }>>}
     */
    async models() {
      let { json } = await request('/v1/models', { timeoutMs: 30_000 });
      return Array.isArray(json?.data) ? json.data : [];
    },

    async poolStatus() {
      return (await request('/v1/pool/status', { timeoutMs: 30_000 })).json;
    },

    /**
     * One non-streaming chat completion.
     * @param {{ model: string, messages: Array<{ role: string, content: string }>, timeoutMs?: number }} input
     * @returns {Promise<{ text: string, usage: object|null, provenance: Record<string, string|null> }>}
     */
    async chat({ model, messages, timeoutMs = 120_000 }) {
      let { json, provenance } = await request('/v1/chat/completions', {
        method: 'POST',
        body: {
          model,
          messages,
          stream: false,
        },
        timeoutMs,
      });
      let message = json?.choices?.[0]?.message ?? {};
      return {
        text: typeof message.content === 'string' ? message.content : '',
        usage: json?.usage ?? null,
        provenance,
      };
    },
  };
}
