#!/usr/bin/env node
// Run from the copied Node runtime outside the app. The same entry supports offline recovery.
import { runDesktopRecovery } from './desktop-recovery.js';

let [, , stateDir, operation] = process.argv;
if (process.env.AGENT_PORTAL_TASK_SECRET) {
  process.stderr.write('An agent run may not start or replace the Portal backend; the running backend is unchanged.\n');
  process.exitCode = 1;
} else if (!stateDir || !['run', 'recover'].includes(operation)) {
  process.stderr.write('Usage: desktop-helper.js <state-dir> run|recover\n');
  process.exitCode = 1;
} else {
  runDesktopRecovery(stateDir, operation === 'recover').catch(error => {
    process.stderr.write(`[desktop recovery] ${error.message}\n`);
    process.exitCode = 1;
  });
}
