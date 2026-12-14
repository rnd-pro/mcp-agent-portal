// A local fake model provider for end-to-end runs of real CLIs in the Sandbox mode: it answers the Anthropic
// Messages API (`POST /v1/messages`, streamed or not) and the OpenAI Responses API (`POST /v1/responses`,
// streamed) with one fixed synthetic text, and records each request's path, the names of its headers and
// whether it carried the expected fake key. It never forwards anything; no real credential or paid call.
import http from 'node:http';

const TEXT = 'synthetic-answer';

/**
 * @param {http.ServerResponse} res
 * @param {[string, object][]} events
 */
function sse(res, events) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  });
  for (let [name, data] of events) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

/**
 * @param {string} model
 * @returns {[string, object][]}
 */
function anthropicEvents(model) {
  return [
    ['message_start', { type: 'message_start', message: { id: 'msg_synthetic', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: TEXT } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
}

/**
 * @param {string} model
 * @returns {[string, object][]}
 */
function responsesEvents(model) {
  let message = {
    type: 'message',
    id: 'msg_synthetic',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text: TEXT, annotations: [] }],
  };
  let response = {
    id: 'resp_synthetic',
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: 'completed',
    output: [message],
    usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 },
  };
  return [
    ['response.created', { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } }],
    ['response.output_text.delta', { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: TEXT }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: message }],
    ['response.completed', { type: 'response.completed', response }],
  ];
}

/**
 * @param {object} options
 * @param {number} options.port loopback port
 * @param {string} options.key the fake key a request must carry
 * @returns {Promise<{server: http.Server, requests: object[], text: string}>}
 */
export function startFakeProvider({ port, key }) {
  let requests = [];
  let server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed = {};
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        parsed = {};
      }
      let auth = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      let url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({
        method: req.method,
        path: url.pathname,
        headerNames: Object.keys(req.headers).sort(),
        fakeKey: auth === key,
        stream: parsed.stream === true,
        model: typeof parsed.model === 'string' ? parsed.model : null,
      });
      let model = typeof parsed.model === 'string' ? parsed.model : 'synthetic-model';
      if (req.method === 'POST' && url.pathname.endsWith('/messages')) {
        if (parsed.stream) return sse(res, anthropicEvents(model));
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'msg_synthetic', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: TEXT }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      if (req.method === 'POST' && url.pathname.endsWith('/responses')) return sse(res, responsesEvents(model));
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'not_found', message: 'synthetic fake provider' } }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      server,
      requests,
      text: TEXT,
    }));
  });
}
