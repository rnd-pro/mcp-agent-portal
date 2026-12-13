// A second Portal process for the lease tests: its own board service on the shared state directory starts
// one project orchestrator turn, reports it on stdout, then follows stdin commands (`finish`, `exit`).
import readline from 'node:readline';

import { createBoardHarness } from './orchestration-board.js';

let harness = createBoardHarness({ dir: process.env.ORCHESTRATION_STATE_DIR });
let projectId = process.env.ORCHESTRATION_PROJECT ?? 'site';
harness.readyCard('other-process-turn', { projectId });
let result = await harness.service.orchestrateWorkItem({ cardId: 'other-process-turn', force: true });

function report(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

report({
  event: 'started',
  pid: process.pid,
  waiting: Boolean(result.waiting),
  turns: harness.pool.calls.filter(call => call.stage === 'orchestrate').length,
});

let lines = readline.createInterface({ input: process.stdin });
for await (let line of lines) {
  if (line === 'finish') {
    await harness.finish('other-process-turn', 'Plan.\nWORKFLOW_RESULT: completed');
    report({
      event: 'finished',
    });
  }
  if (line === 'exit') break;
}
lines.close();
process.exit(0);
