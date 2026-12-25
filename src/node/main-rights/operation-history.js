import path from 'node:path';

import { readHistory } from '../../../packages/agent-pool-mcp/src/operations/operation-records.js';
import { portalStateDir } from '../ops/portal-paths.js';

/** @returns {object[]} finished operations of this host, oldest first */
export function operationHistory() {
  return readHistory(process.env.AGENT_POOL_LEDGER_DIR || path.join(portalStateDir(), 'agent-pool-ledger'));
}
