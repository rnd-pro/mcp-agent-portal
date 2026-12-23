import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  mergeRoleChoice,
  modelFamily,
  normalizeRoleChoice,
  resolveStageRole,
  reworkContinuity,
  reworkDeltaBrief,
} from '../../src/node/workflow-stage-roles.js';

const POOL = [
  'backend-engineer',
  'ui-engineer',
];

function specialtyPrefers(slug) {
  return candidates => (candidates.includes(slug) ? slug : null);
}

describe('orchestrator role choice', () => {
  test('the orchestrator choice wins over the specialty score', () => {
    let role = resolveStageRole({
      stage: 'execute',
      pool: POOL,
      roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } },
      specialty: specialtyPrefers('backend-engineer'),
    });
    assert.deepEqual(role, { agent: 'ui-engineer', source: 'orchestrator', reason: 'CSS-only change' });
  });

  test('the orchestrator may choose any specialist role for execution, but not itself', () => {
    let choose = agent => resolveStageRole({
      stage: 'execute',
      pool: POOL,
      roleChoice: {
        execute: {
          agent,
          reason: 'the work fits the role',
        },
      },
      specialty: specialtyPrefers('backend-engineer'),
    });
    assert.equal(choose('ui-designer').agent, 'ui-designer');
    assert.equal(choose('ui-designer').source, 'orchestrator');
    assert.equal(choose('orchestrator').refused, true);
    assert.equal(choose('orchestrator').reason, 'role_not_in_pool');
  });

  test('an audit choice outside the stage pool is refused with a named reason and no fallback', () => {
    let calls = 0;
    let role = resolveStageRole({
      stage: 'audit',
      pool: POOL,
      roleChoice: { audit: { agent: 'qa-engineer', reason: 'test-only change' } },
      specialty: () => {
        calls += 1;
        return 'backend-engineer';
      },
    });
    assert.equal(role.refused, true);
    assert.equal(role.reason, 'role_not_in_pool');
    assert.match(role.message, /qa-engineer/);
    assert.equal(calls, 0);
  });

  test('a choice for another stage does not affect this stage', () => {
    let role = resolveStageRole({
      stage: 'execute',
      pool: POOL,
      roleChoice: { audit: { agent: 'qa-engineer', reason: 'audit only' } },
      specialty: specialtyPrefers('ui-engineer'),
    });
    assert.deepEqual(role, { agent: 'ui-engineer', source: 'specialty', reason: 'specialty score for this card' });
  });

  test('a choice needs an agent and a reason', () => {
    assert.throws(() => normalizeRoleChoice({ execute: { agent: 'ui-engineer' } }), /needs an "agent" slug and a short "reason"/);
    assert.throws(() => normalizeRoleChoice({ audit: { reason: 'no agent' } }), /roleChoice\.audit/);
  });

  test('an update patch changes only the stages it names', () => {
    let merged = mergeRoleChoice(
      { execute: { agent: 'ui-engineer', reason: 'UI work' } },
      { audit: { agent: 'code-reviewer', reason: 'review the UI diff' } },
    );
    assert.deepEqual(merged, {
      execute: { agent: 'ui-engineer', reason: 'UI work' },
      audit: { agent: 'code-reviewer', reason: 'review the UI diff' },
    });
  });
});

describe('role source', () => {
  test('an assigned agent in the pool is recorded as assigned', () => {
    let role = resolveStageRole({
      stage: 'execute',
      pool: POOL,
      assigned: 'ui-engineer',
      specialty: specialtyPrefers('backend-engineer'),
    });
    assert.equal(role.source, 'assigned');
    assert.equal(role.agent, 'ui-engineer');
  });

  test('the specialty score is recorded as specialty', () => {
    let role = resolveStageRole({
      stage: 'execute',
      pool: POOL,
      specialty: specialtyPrefers('backend-engineer'),
    });
    assert.equal(role.source, 'specialty');
    assert.equal(role.agent, 'backend-engineer');
  });

  test('a stage with no signal falls back to the first connected agent', () => {
    let role = resolveStageRole({
      stage: 'execute',
      pool: POOL,
      specialty: () => null,
    });
    assert.deepEqual(role, { agent: 'backend-engineer', source: 'fallback', reason: 'first connected agent of the stage' });
  });
});

describe('independent auditor', () => {
  test('an orchestrator choice of the executor as auditor is refused', () => {
    let role = resolveStageRole({
      stage: 'audit',
      pool: POOL,
      roleChoice: { audit: { agent: 'ui-engineer', reason: 'reviews its own UI' } },
      executors: ['ui-engineer'],
      specialty: specialtyPrefers('ui-engineer'),
    });
    assert.equal(role.refused, true);
    assert.equal(role.reason, 'auditor_is_executor');
  });

  test('the auditor is never the executor when the card is assigned to it', () => {
    let role = resolveStageRole({
      stage: 'audit',
      pool: POOL,
      assigned: 'ui-engineer',
      executors: ['ui-engineer'],
      specialty: candidates => candidates[0],
    });
    assert.equal(role.agent, 'backend-engineer');
    assert.notEqual(role.agent, 'ui-engineer');
  });

  test('a pool whose only agent executed the card refuses the audit', () => {
    let role = resolveStageRole({
      stage: 'audit',
      pool: ['ui-engineer'],
      executors: ['ui-engineer'],
      specialty: () => null,
    });
    assert.equal(role.refused, true);
    assert.equal(role.reason, 'no_independent_auditor');
  });

  test('the auditor differs from every executor of the card, not only the last one', () => {
    let role = resolveStageRole({
      stage: 'audit',
      pool: POOL,
      executors: ['ui-engineer', 'backend-engineer'],
      specialty: candidates => candidates[0],
    });
    assert.equal(role.refused, true);
    assert.equal(role.reason, 'no_independent_auditor');
  });

  test('an orchestrator auditor choice that executed an earlier round is refused', () => {
    let role = resolveStageRole({
      stage: 'audit',
      pool: POOL,
      roleChoice: { audit: { agent: 'ui-engineer', reason: 'reviews the UI' } },
      executors: ['ui-engineer', 'backend-engineer'],
      specialty: () => null,
    });
    assert.equal(role.refused, true);
    assert.equal(role.reason, 'auditor_is_executor');
  });

  test('an explicit argument naming the executor is refused for an audit', () => {
    let role = resolveStageRole({
      stage: 'audit',
      pool: POOL,
      explicit: 'ui-engineer',
      executors: ['ui-engineer'],
      specialty: () => null,
    });
    assert.equal(role.reason, 'auditor_is_executor');
  });
});

describe('rework continuity', () => {
  let previous = {
    agent: 'ui-engineer',
    model: 'claude-sonnet-5-5',
    cwd: '/work/card-worktree',
    sessionId: 'session-1',
  };

  test('a compatible rework resumes the previous executor session', () => {
    let result = reworkContinuity({
      previous,
      current: { agent: 'ui-engineer', model: 'claude-sonnet-5-5', cwd: '/work/card-worktree' },
    });
    assert.deepEqual(result, { resume: true, sessionId: 'session-1', reason: 'compatible' });
  });

  test('a same-family model escalation keeps the session compatible', () => {
    let result = reworkContinuity({
      previous,
      current: { agent: 'ui-engineer', model: 'claude-opus-5-5', cwd: '/work/card-worktree' },
    });
    assert.equal(result.resume, true);
  });

  test('a different role, worktree, model family or missing session starts a new chat with a reason', () => {
    let current = { agent: 'ui-engineer', model: 'claude-sonnet-5-5', cwd: '/work/card-worktree' };
    assert.equal(reworkContinuity({ previous, current: { ...current, agent: 'backend-engineer' } }).reason, 'different_role');
    assert.equal(reworkContinuity({ previous, current: { ...current, cwd: '/work/other' } }).reason, 'different_worktree');
    assert.equal(reworkContinuity({ previous, current: { ...current, model: 'gpt-5' } }).reason, 'different_model_family');
    assert.equal(reworkContinuity({ previous: { ...previous, sessionId: null }, current }).reason, 'no_previous_session');
    assert.equal(reworkContinuity({ previous: null, current }).reason, 'no_previous_executor');
  });

  test('model family is the leading segment of the model id', () => {
    assert.equal(modelFamily('claude-opus-5-5'), 'claude');
    assert.equal(modelFamily('  '), null);
  });
});

describe('rework delta brief', () => {
  test('the brief carries the findings and changed instructions only', () => {
    let brief = reworkDeltaBrief({
      reason: 'Audit: the empty state text is missing.',
      changedBody: 'Also add the empty state.',
    });
    assert.match(brief, /apply only this delta/);
    assert.match(brief, /Audit: the empty state text is missing\./);
    assert.match(brief, /Also add the empty state\./);
    assert.doesNotMatch(brief, /Workflow card id/);
  });

  test('an unchanged instruction adds no changed-instructions block', () => {
    let brief = reworkDeltaBrief({ reason: 'Audit: fix the test name.', changedBody: null });
    assert.doesNotMatch(brief, /Changed instructions/);
  });

  test('a run the run limit stopped says so and lists the criteria still to meet', () => {
    let brief = reworkDeltaBrief({
      stopped: { reason: 'ceiling', limitSeconds: 2400 },
      remaining: ['Empty state is shown', 'Tests pass'],
    });
    assert.match(brief, /Stopped: the previous run ended at its run limit \(ceiling 2400 s\) before it finished\. Its worktree holds the partial work\./);
    assert.match(brief, /Still to do, checked against the worktree:\n- Empty state is shown\n- Tests pass/);
    assert.doesNotMatch(reworkDeltaBrief({ changedBody: null }), /Stopped/);
  });

  test('a fresh session brief does not claim the session already holds the full brief', () => {
    let brief = reworkDeltaBrief({ reason: 'Audit: fix the test name.', sessionHoldsBrief: false });
    assert.doesNotMatch(brief, /already holds the full brief/);
    assert.match(brief, /Audit: fix the test name\./);
  });
});
