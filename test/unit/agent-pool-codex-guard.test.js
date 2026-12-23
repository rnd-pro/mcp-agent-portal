import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { codexRunControls } from '../../packages/agent-pool-mcp/src/runner/codex-run-guard.js';
import { hookResponse, RUN_GUARD_ENV } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';

const HOOK_COMMAND = 'node /opt/agent-pool/claude-run-guard.js';
const HISTORY_WRITE = ['git', 'commit', '-m', 'done'].join(' ');

function guard(overrides = {}) {
  return {
    stage: 'execute',
    orchestrateOnly: false,
    workerRun: true,
    readOnly: false,
    subagents: null,
    access: { enforced: false },
    ...overrides,
  };
}

describe('Codex run guard: the Claude Code hook rules applied through Codex hook configuration', () => {
  it('installs the guard hook for one invocation, with the trust bypass Agent Pool needs', () => {
    let controls = codexRunControls(guard(), { hookCommand: HOOK_COMMAND });
    assert.equal(controls.args[0], '-c');
    assert.match(controls.args[1], /^hooks\.PreToolUse=\[\{ matcher = "Agent\|Task\|Bash\|Monitor\|Grep\|Glob", hooks = \[\{ type = "command", command = "node \/opt\/agent-pool\/claude-run-guard\.js" \}\] \}\]$/);
    assert.equal(controls.args[2], '--dangerously-bypass-hook-trust');
    assert.equal(JSON.parse(controls.env[RUN_GUARD_ENV]).workerRun, true);
  });

  it('gives a consultation the all-tools matcher alone, not joined with the edit tool', () => {
    let controls = codexRunControls(guard({ stage: 'consult', readOnly: true, consultation: true }), { hookCommand: HOOK_COMMAND });
    assert.match(controls.args[1], /^hooks\.PreToolUse=\[\{ matcher = "\*", hooks = /);
  });

  it('refuses a git history write from a worker run and allows a read', () => {
    let refusal = hookResponse(JSON.stringify({ tool_name: 'Bash', tool_input: { command: HISTORY_WRITE } }), JSON.stringify(guard()));
    assert.match(refusal.hookSpecificOutput.permissionDecisionReason, /Git history writes/);
    assert.equal(hookResponse(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }), JSON.stringify(guard())), null);
  });

  it('refuses the edit tool of a read-only audit run, as the Claude guard does for its edit tools', () => {
    let audit = JSON.stringify(guard({ stage: 'audit', readOnly: true }));
    let refusal = hookResponse(JSON.stringify({ tool_name: 'apply_patch', tool_input: {} }), audit);
    assert.match(refusal.hookSpecificOutput.permissionDecisionReason, /apply_patch is refused/);
  });
});
