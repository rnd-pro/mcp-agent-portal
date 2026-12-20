import path from 'node:path';
import { isIsolationMode } from '../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { guardPortalPath } from '../src/node/ops/isolation.js';
import { rebuildSessions } from '../src/node/chat-events/session-journal.js';

if (!isIsolationMode() || !process.argv[2]) {
  throw new Error('Pass an isolated chat directory under the test or review profile.');
}
let directory = guardPortalPath(path.resolve(process.argv[2]));
let report = rebuildSessions(directory);
console.log(JSON.stringify({ sessions: report.length, events: report.reduce((count, row) => count + row.lastJournalSeq, 0) }));
