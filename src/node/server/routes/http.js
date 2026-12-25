/** The body of a request is not what every route expects: a JSON object or array. */
class RequestBodyError extends SyntaxError {}

/**
 * @param {string} text
 * @returns {any}
 */
function parsedBody(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new RequestBodyError(error.message);
  }
  if (body === null || typeof body !== 'object') throw new RequestBodyError('The request body must be a JSON object');
  return body;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
export function parseBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString();
      if (body.length > maxBytes) {
        req.destroy(new Error('Payload Too Large'));
        reject(new Error('Payload Too Large'));
      }
    });
    req.on('end', () => {
      try { resolve(parsedBody(body)); }
      catch (err) { reject(err); }
    });
  });
}

export function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

/**
 * Run a request handler. One that throws or rejects ends its own request only: a malformed body is answered with 400,
 * anything else with 500 and one log line. An answer that has already begun is cut off instead.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} handler
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {Promise<void>} never rejects
 */
export async function runHandler(handler, req, res) {
  try {
    await handler(req, res);
  } catch (error) {
    let malformed = error instanceof RequestBodyError;
    if (!malformed) {
      let reason = String(error?.message ?? error).replace(/\s+/g, ' ');
      console.error(`[http] ${req.method} ${String(req.url).split('?')[0]} failed: ${reason}`);
    }
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else if (malformed) json(res, { error: 'The request body must be a JSON object' }, 400);
    else json(res, { error: 'Internal server error' }, 500);
  }
}
