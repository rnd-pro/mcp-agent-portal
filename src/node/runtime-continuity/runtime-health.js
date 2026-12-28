// Also copied into the standalone desktop helper. Only Node built-ins are available there.
import http from 'node:http';

// A full startup can spend three seconds checking Agent Pool before sending headers.
const PROBE_TIMEOUT_MS = 5000;

/**
 * Bound the whole response, even if the server keeps sending fragments.
 * @param {number} port
 * @param {number} [remainingMs] time left for this startup
 * @returns {Promise<any>}
 */
export function readRuntimeHealth(port, remainingMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let signal = AbortSignal.timeout(Math.min(remainingMs, PROBE_TIMEOUT_MS));
    let request = http.get({
      host: '127.0.0.1',
      port,
      path: '/api/runtime/continuity',
      signal,
    }, response => {
      response.once('error', reject);
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error(`Runtime health returned HTTP ${response.statusCode}.`));
        return;
      }
      let chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Invalid runtime health response.'));
        }
      });
    });
    request.once('error', reject);
  });
}
