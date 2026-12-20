import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { claudeRunControls, claudeRunGuard, decideToolUse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import * as readOnlyCalls from '../../packages/agent-pool-mcp/src/runner/read-only-calls.js';

const BOARD_TOOL = 'mcp__agent-portal__workflow_board';
const HUB_TOOL = 'mcp__agent-portal__call_tool';

function orchestrateGuard({ workItemId = 'card-1', commitDecisionCardId = 'card-1' } = {}) {
  return claudeRunGuard({
    stage: 'orchestrate',
    access: { enforced: false },
    operations: null,
    workItemId,
    commitDecisionCardId,
  });
}

function executeGuard() {
  return claudeRunGuard({ stage: 'execute', access: { enforced: false }, operations: null, workItemId: 'card-1' });
}

function boardEvent(input) {
  return { tool_name: BOARD_TOOL, tool_input: { boardId: 'agent-workflow-default', cardId: 'card-1', ...input } };
}

function bash(command) {
  return { tool_name: 'Bash', tool_input: { command } };
}

describe('orchestrator commit decision on the card that waits for it', () => {
  it('allows commit_review on the waiting card', () => {
    let refusal = decideToolUse(boardEvent({
      action: 'commit_review',
      commitReview: { paths: ['src/a.js'], message: { subject: 'fix: a', body: '' } },
    }), orchestrateGuard());

    assert.equal(refusal, null);
  });

  it('allows commit_card to commit, finish the decision or record no_commit', () => {
    for (let input of [{}, { decision: 'finish' }, { decision: 'no_commit', reason: 'docs only' }]) {
      let refusal = decideToolUse(boardEvent({ action: 'commit_card', ...input }), orchestrateGuard());

      assert.equal(refusal, null, JSON.stringify(input));
    }
  });

  it('allows the commit decision forwarded through the hub call_tool', () => {
    let refusal = decideToolUse({
      tool_name: HUB_TOOL,
      tool_input: { name: 'workflow_board', arguments: { action: 'commit_card', cardId: 'card-1', decision: 'finish' } },
    }, orchestrateGuard());

    assert.equal(refusal, null);
  });

  it('allows completion only on the scoped card', () => {
    assert.equal(
      decideToolUse(boardEvent({ action: 'complete_card', reason: 'done' }), orchestrateGuard()), null,
    );
    assert.match(decideToolUse(
      boardEvent({ action: 'complete_card', cardId: 'other', reason: 'done' }), orchestrateGuard(),
    ), /Only reading MCP tools run here/);
    assert.match(decideToolUse(boardEvent({ action: 'complete_card', reason: 'done' }), orchestrateGuard({
      commitDecisionCardId: null,
    })), /Only reading MCP tools run here/);
  });

  it('refuses the commit decision when the card does not wait for it', () => {
    let refusal = decideToolUse(boardEvent({ action: 'commit_card', decision: 'finish' }), orchestrateGuard({
      commitDecisionCardId: null,
    }));

    assert.match(refusal, /Only reading MCP tools run here/);
  });

  it('refuses the commit decision on another card than the one the run works on', () => {
    let refusal = decideToolUse(boardEvent({ cardId: 'card-2', action: 'commit_review' }), orchestrateGuard());

    assert.match(refusal, /Only reading MCP tools run here/);
  });

  it('refuses a commit decision whose waiting card is not the run card', () => {
    let refusal = decideToolUse(boardEvent({ action: 'commit_card', decision: 'finish' }), orchestrateGuard({
      workItemId: 'card-1',
      commitDecisionCardId: 'card-2',
    }));

    assert.match(refusal, /Only reading MCP tools run here/);
  });

  it('refuses other board writes on the waiting card', () => {
    for (let input of [
      { action: 'update_item', patch: { title: 'renamed' } },
      { action: 'move_item', toColumnId: 'done' },
      { action: 'reply', body: 'hello' },
    ]) {
      let refusal = decideToolUse(boardEvent(input), orchestrateGuard());

      assert.match(refusal, /Only reading MCP tools run here/, input.action);
    }
  });

  it('keeps a shell git commit refused on the waiting card: the commit path is commit_card', () => {
    let refusal = decideToolUse(bash('git commit -m "fix"'), orchestrateGuard());

    assert.match(refusal, /commit_card/);
  });
});

describe('workers cannot write git history', () => {
  it('refuses git commit and git push in an execute run', () => {
    for (let command of [
      'git commit -m "x"',
      'git push origin main',
      'git -C ../card push origin HEAD',
      'git --no-pager commit --amend',
      'npm test && git commit -am "x"',
      'git add . ; git commit -m x',
      'echo ok | git push',
      'git merge agent-portal/other',
      'git rebase main',
      'git tag v1.0.0',
    ]) {
      let refusal = decideToolUse(bash(command), executeGuard());

      assert.match(refusal, /Git history writes/, command);
      assert.match(refusal, /commit_card/, command);
    }
  });

  it('refuses git commit in a read-only audit run as well', () => {
    let refusal = decideToolUse(bash('git commit -m "x"'), claudeRunGuard({
      stage: 'audit',
      readOnly: true,
      access: { enforced: false },
      operations: null,
    }));

    assert.match(refusal, /Git history writes/);
  });

  it('leaves a chat run without a stage or card free to commit, and installs no Bash hook for it', () => {
    let chatGuard = claudeRunGuard({ access: { enforced: false }, operations: null });

    assert.equal(decideToolUse(bash('git commit -m "x"'), chatGuard), null);
    let { args } = claudeRunControls(chatGuard, { hookCommand: 'hook' });
    let matcher = JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0].matcher;

    assert.equal(matcher.split('|').includes('Bash'), false);
  });

  it('keeps read-only git and ordinary shell commands allowed in an execute run', () => {
    for (let command of ['git status --short', 'git diff HEAD', 'git log --oneline -5', 'npm test', 'git commit-graph verify']) {
      assert.equal(decideToolUse(bash(command), executeGuard()), null, command);
    }
  });

  it('reports the history write subcommand and nothing for read-only git', () => {
    assert.equal(readOnlyCalls.gitHistoryWrite('git -c user.name=x commit -m y'), 'commit');
    assert.equal(readOnlyCalls.gitHistoryWrite('git status'), null);
    assert.equal(readOnlyCalls.gitHistoryWrite('git log --grep commit'), null);
    assert.equal(readOnlyCalls.gitHistoryWrite(undefined), null);
  });

  it('installs the Bash hook on an execute run, so the refusal reaches it', () => {
    let { args } = claudeRunControls(executeGuard());
    let settingsIndex = args.indexOf('--settings');

    assert.notEqual(settingsIndex, -1);
    let settings = JSON.parse(args[settingsIndex + 1]);
    let matcher = settings.hooks.PreToolUse[0].matcher;

    assert.ok(matcher.split('|').includes('Bash'));
  });
});
