/**
 * Keep a broken connection from ending the process: a WebSocket without an `error` listener throws. The log gets one
 * line per connection and never a part of a message; a JSON error quotes the text it could not read.
 * @param {import('ws').WebSocket} ws
 * @param {string} label start of the log line
 * @returns {(problem: string) => void} report another problem of the same connection
 */
export function reportSocketProblems(ws, label) {
  let reported = false;
  let report = (problem) => {
    if (reported) return;
    reported = true;
    console.error(`${label}: ${problem}; further problems of this connection are not logged`);
  };
  ws.on('error', (error) => {
    report(`connection error (${/** @type {any} */ (error)?.code ?? error?.name})`);
    // The `close` event that follows runs the clean-up of the connection.
    ws.close();
  });
  return report;
}

/**
 * @param {import('ws').RawData} data
 * @returns {Record<string, any>|null} null for anything but a JSON object
 */
export function parsedMessage(data) {
  try {
    let msg = JSON.parse(data.toString());
    return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
  } catch {
    return null;
  }
}
