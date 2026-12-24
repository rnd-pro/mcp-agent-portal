// Worker thread for the runtime snapshot: runs the synchronous host and process-table readers off the app's event
// loop. It returns compact data only: host signals and process rows (PID, group, parent, start time, name). A failed
// process table keeps the host reading and carries its reason; a failed host reading is an error of the whole sample.
import os from 'node:os';
import { parentPort } from 'node:worker_threads';

import { hostSignalReader } from '../../../packages/agent-pool-mcp/src/operations/host-signals.js';
import { readProcessTable } from '../../../packages/agent-pool-mcp/src/operations/process-identity.js';

// An error crosses to the app as plain data; the app logs it and shows its code only.
let plain = error => ({
  code: error.code ?? null,
  name: error.name,
  message: error.message,
});

const readHost = hostSignalReader(os.homedir());

parentPort.on('message', () => {
  let started = performance.now();
  let host;
  let hostReadAt;
  try {
    host = readHost();
    hostReadAt = Date.now();
  } catch (error) {
    parentPort.postMessage({ error: plain(error) });
    return;
  }
  let table = null;
  let tableError = null;
  try {
    table = readProcessTable();
  } catch (error) {
    tableError = plain(error);
  }
  parentPort.postMessage({
    host,
    hostReadAt,
    rows: table ? [...table.rows.values()] : null,
    tableReadAt: table?.readAt ?? null,
    tableError,
    durationMs: performance.now() - started,
  });
});
