const PROTOCOL_VERSION = '2025-06-18';
// Answering an approval prompt needs the stateless protocol: the prompt comes back as an `input_required`
// result, and the call is sent again with the answer and the server's `requestState`.
const APPROVAL_PROTOCOL_VERSION = '2026-07-28';
const APPROVAL_INPUT = 'approval_choice';

export class WorkspaceMcpError extends Error {
  /**
   * @param {string} code `google_auth_required` (token refused), `scope_missing`, `quota_exceeded`,
   *   `tool_error`, `mcp_error`, `permission_denied`, `confirmation_required`
   * @param {string} message
   * @param {{ retryAfterMs?: number, reason?: string, status?: number }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

function retryAfterMs(response) {
  let value = response.headers.get('retry-after');
  if (!value) return undefined;
  let seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  let date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

/**
 * The JSON-RPC message answering `id` from a Streamable HTTP response: plain JSON, or the matching event of a
 * `text/event-stream` body.
 * @param {Response} response
 * @param {number} id
 */
async function readRpcResponse(response, id) {
  let type = response.headers.get('content-type') ?? '';
  let text = await response.text();
  if (!type.includes('text/event-stream')) return JSON.parse(text);
  for (let event of text.split(/\r?\n\r?\n/)) {
    let data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) continue;
    let message = JSON.parse(data);
    if (message.id === id) return message;
  }
  throw new WorkspaceMcpError('mcp_error', 'The MCP server closed the event stream without an answer.');
}

/**
 * The structured result of a tool call: `structuredContent`, or the first text content parsed as JSON (as the
 * Workspace servers return Google API responses), or the text itself.
 * @param {{ structuredContent?: object, content?: Array<{ type: string, text?: string }> }} result
 */
export function toolResultValue(result) {
  if (result?.structuredContent) return result.structuredContent;
  let text = result?.content?.find(item => item.type === 'text')?.text;
  if (text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * The readable part of a refused request's body: the Workspace servers answer an HTTP error (such as an API not
 * enabled in the token's project) with a JSON-RPC tool result whose text says why.
 * @param {string} body
 */
function errorText(body) {
  try {
    let text = JSON.parse(body)?.result?.content?.find(item => item.type === 'text')?.text;
    return typeof text === 'string' ? text : body;
  } catch {
    return body;
  }
}

/**
 * Whether a refused request's body is the Workspace servers' "user confirmation required" error (JSON-RPC
 * -32021 asking for the form elicitation capability).
 * @param {string} body
 */
function confirmationRequired(body) {
  try {
    return JSON.parse(body)?.error?.code === -32021;
  } catch {
    return false;
  }
}

/**
 * The answers Google offers in the approval prompt of an `input_required` result; null when the result asks
 * for anything else.
 * @param {any} result
 * @returns {string[] | null}
 */
export function offeredApprovals(result) {
  let requests = result?.inputRequests ?? {};
  let names = Object.keys(requests);
  if (names.length !== 1 || names[0] !== APPROVAL_INPUT) return null;
  return requests[APPROVAL_INPUT].params?.requestedSchema?.properties?.[APPROVAL_INPUT]?.enum ?? [];
}

/**
 * A programmatic client for one remote MCP server over Streamable HTTP with an OAuth bearer token (no LLM in
 * the loop). A refused token is refreshed and retried once; HTTP 429 becomes `quota_exceeded` with the
 * server's Retry-After; `onRequest` sees every request for metering. A call Google holds for a person's
 * confirmation fails with `confirmation_required`, unless `approvalChoice` names a saved answer for that tool:
 * then the client gives that answer (only if Google offers it) and reports it to `onApproval`.
 * @param {object} options
 * @param {string} options.url
 * @param {(options?: { forceRefresh?: boolean }) => Promise<string>} options.getAccessToken
 * @param {(method: string) => void} [options.onRequest]
 * @param {(tool: string) => import('./approvals.js').ApprovalChoice | undefined} [options.approvalChoice]
 * @param {(approval: { tool: string, choice: import('./approvals.js').ApprovalChoice, args: object }) => void} [options.onApproval]
 * @param {typeof fetch} [options.fetch]
 * @param {string} [options.clientName]
 */
export function createMcpClient(options) {
  let { url, getAccessToken, onRequest = () => {}, clientName = 'agent-portal' } = options;
  let { approvalChoice = () => undefined, onApproval = () => {} } = options;
  let fetchImpl = options.fetch ?? globalThis.fetch;
  let nextId = 1;
  let sessionId = null;
  let initialized = null;
  let clientInfo = {
    name: clientName,
    version: '1',
  };

  async function post(message, expectAnswer, stateless = false) {
    for (let attempt = 0; ; attempt += 1) {
      let token = await getAccessToken({
        forceRefresh: attempt > 0,
      });
      onRequest(message.method);
      let response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          ...(stateless ? {
            'MCP-Protocol-Version': APPROVAL_PROTOCOL_VERSION,
            'Mcp-Method': message.method,
            'Mcp-Name': message.params.name,
          } : {
            'MCP-Protocol-Version': PROTOCOL_VERSION,
            ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
          }),
        },
        body: JSON.stringify(message),
      });
      if (!stateless) sessionId = response.headers.get('mcp-session-id') ?? sessionId;
      if (response.status === 401 && attempt === 0) continue;
      if (response.status === 401) {
        throw new WorkspaceMcpError('google_auth_required', 'The Google Workspace MCP server refused the sign-in. If you just signed in, the OAuth client is probably not marked "Use this client for an AI-powered agent".', {
          reason: 'token_refused',
        });
      }
      if (response.status === 403 && /insufficient_scope/.test(response.headers.get('www-authenticate') ?? '')) {
        throw new WorkspaceMcpError('scope_missing', 'The Google sign-in lacks a scope this request needs; sign in again.');
      }
      if (response.status === 429) {
        throw new WorkspaceMcpError('quota_exceeded', 'The Google Workspace MCP quota is used up for now.', {
          retryAfterMs: retryAfterMs(response),
        });
      }
      if (!expectAnswer) return null;
      if (!response.ok) {
        let body = await response.text().catch(() => '');
        if (confirmationRequired(body)) {
          throw new WorkspaceMcpError('confirmation_required', `Google requires a person to confirm ${message.params?.name ?? message.method} (form elicitation), which this programmatic client answers only with a saved approval for that tool (the plugin's \`approvals\` setting). Under the default policy this applies to files owned by another account.`);
        }
        throw new WorkspaceMcpError(response.status === 403 ? 'permission_denied' : 'mcp_error', `MCP request ${message.method} failed (${response.status}): ${errorText(body).slice(0, 300)}`, {
          status: response.status,
        });
      }
      let answer = await readRpcResponse(response, message.id);
      if (answer.error) throw new WorkspaceMcpError('mcp_error', `MCP ${message.method} failed: ${answer.error.message}`);
      return answer.result;
    }
  }

  function request(method, params = {}, stateless = false) {
    return post({
      jsonrpc: '2.0',
      id: nextId++,
      method,
      params,
    }, true, stateless);
  }

  /**
   * Repeats a call Google held for confirmation, this time able to answer the prompt, and answers it with
   * `choice`.
   * @param {string} name
   * @param {object} args
   * @param {import('./approvals.js').ApprovalChoice} choice
   */
  async function callWithApproval(name, args, choice) {
    let params = {
      name,
      arguments: args,
      _meta: {
        'io.modelcontextprotocol/clientCapabilities': {
          elicitation: {
            form: {},
          },
        },
        'io.modelcontextprotocol/protocolVersion': APPROVAL_PROTOCOL_VERSION,
        'io.modelcontextprotocol/clientInfo': clientInfo,
      },
    };
    let first = await request('tools/call', params, true);
    if (first?.resultType !== 'input_required') return first;
    let offered = offeredApprovals(first);
    if (!offered) {
      throw new WorkspaceMcpError('confirmation_required', `Google asks for input on ${name} that the saved approval cannot answer.`);
    }
    if (!offered.includes(choice)) {
      throw new WorkspaceMcpError('confirmation_required', `Google does not offer ${choice} for ${name} on this file (offered: ${offered.join(', ')}).`);
    }
    let answered = await request('tools/call', {
      ...params,
      requestState: first.requestState,
      inputResponses: {
        [APPROVAL_INPUT]: {
          action: 'accept',
          content: {
            [APPROVAL_INPUT]: choice,
          },
        },
      },
    }, true);
    if (answered?.resultType === 'input_required') {
      throw new WorkspaceMcpError('confirmation_required', `Google did not accept ${choice} for ${name}.`);
    }
    onApproval({
      tool: name,
      choice,
      args,
    });
    return answered;
  }

  function ensureInitialized() {
    initialized ??= request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo,
    }).then(() => post({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }, false)).catch((error) => {
      initialized = null;
      throw error;
    });
    return initialized;
  }

  return {
    url,

    /** @returns {Promise<Array<{ name: string, description?: string, inputSchema?: object, annotations?: object }>>} */
    async listTools() {
      await ensureInitialized();
      return (await request('tools/list')).tools ?? [];
    },

    /**
     * The raw MCP result of a tool call.
     * @param {string} name
     * @param {object} args
     */
    async callToolRaw(name, args) {
      await ensureInitialized();
      try {
        return await request('tools/call', {
          name,
          arguments: args,
        });
      } catch (error) {
        let choice = approvalChoice(name);
        if (error.code !== 'confirmation_required' || !choice) throw error;
        return callWithApproval(name, args, choice);
      }
    },

    /**
     * A tool call's value (see `toolResultValue`); a result flagged `isError` throws `tool_error`.
     * @param {string} name
     * @param {object} args
     */
    async callTool(name, args) {
      let result = await this.callToolRaw(name, args);
      let value = toolResultValue(result);
      if (result?.isError) {
        throw new WorkspaceMcpError('tool_error', `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
      }
      return value;
    },
  };
}
