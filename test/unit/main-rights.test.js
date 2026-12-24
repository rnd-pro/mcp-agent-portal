import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { MAIN_CALLER, REFUSED_CALLERS, contextOf, createRightsHarness } from './fixtures/main-rights.js';
import { touchesLimitState } from '../../src/node/server/state-write-guard.js';
import { setVerifiedRunLookup, verifiedToolContext } from '../../src/node/server/agent-identity-resolver.js';
import { getTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { MAIN_RIGHTS, MAIN_SETTING_KEYS } from '../../src/node/main-rights/rights.js';

const RECONCILE = Object.freeze({
  right: 'settings',
  key: 'reconcileMinutes',
  value: 20,
});

let harness;

beforeEach(() => {
  harness = createRightsHarness();
});

afterEach(async () => {
  mock.restoreAll();
  await harness.close();
});

function lifecycle() {
  return harness.sg.getSettings().workspaceLifecycle ?? {};
}

describe('the five named rights', () => {
  it('lists restart, update, settings, roles_skills and workflow with their undo statement', async () => {
    let { rights } = await harness.call({ action: 'list' });
    assert.deepEqual(rights.map(({ right, undo }) => [right, undo]), [
      ['restart', 'none'],
      ['update', 'none'],
      ['settings', 'supported'],
      ['roles_skills', 'supported'],
      ['workflow', 'supported'],
    ]);
  });
});

describe('only the live MAIN run may use the rights', () => {
  for (let [label, caller] of REFUSED_CALLERS) {
    it(`refuses ${label} on every right and action with one refused row each`, async () => {
      let owned = await harness.applied(RECONCILE);
      let before = harness.rows().length;
      let calls = [
        ...Object.keys(MAIN_RIGHTS).map(right => ({ action: 'preview', right })),
        { action: 'preview', ...RECONCILE },
        { action: 'list' },
        { action: 'apply', previewId: 'any' },
        { action: 'undo', recordId: owned.recordId },
      ];
      for (let args of calls) assert.equal((await harness.call(args, contextOf(caller))).ok, false);
      let rows = harness.rows().slice(before);
      assert.equal(rows.length, calls.length);
      assert.ok(rows.every(row => row.result === 'refused' && row.reason === 'not_main'));
      assert.equal(lifecycle().reconcileMinutes, 20);
    });
  }

  it('asks for the caller again, so a cached MAIN context does not help an ended run', async () => {
    let context = { caller: MAIN_CALLER, freshCaller: () => ({ ...MAIN_CALLER, main: false }) };
    assert.equal((await harness.call({ action: 'list' }, context)).ok, false);
  });

  it('resolves MAIN from the task secret: its own turn only, not a worker on its card, a revoked or a foreign secret', () => {
    let store = getTaskSecretStore();
    let { secret } = store.mint({ taskId: 'task-turn', serverAssignedSlug: 'orchestrator' });
    let run = { runId: 'run-turn', cardId: 'card-main', main: true, mainTurn: true };
    let mainOf = value => verifiedToolContext(value).freshCaller().main;
    try {
      setVerifiedRunLookup(taskId => (taskId === 'task-turn' ? run : null));
      assert.equal(mainOf(secret), true);
      run = { ...run, mainTurn: false };
      assert.equal(mainOf(secret), false);
      run = null;
      assert.equal(mainOf(secret), false);
      assert.equal(mainOf(undefined), false);
      assert.equal(mainOf('forged'), false);
    } finally {
      setVerifiedRunLookup(() => null);
    }
  });
});

describe('settings right: preview, apply and undo', () => {
  it('changes one setting and restores it, with one journal row and one history entry each', async () => {
    let preview = await harness.call({ action: 'preview', ...RECONCILE });
    assert.deepEqual([preview.before, preview.after], [15, 20]);
    assert.equal(lifecycle().reconcileMinutes, undefined, 'a preview changes nothing');
    let applied = await harness.call({ action: 'apply', previewId: preview.previewId });
    assert.equal(lifecycle().reconcileMinutes, 20);
    let undone = await harness.undo(applied.recordId);
    assert.equal(undone.ok, true);
    assert.equal(lifecycle().reconcileMinutes, 15);
    assert.deepEqual(harness.rowKeys(), ['main_right.preview:accepted', 'main_right.apply:accepted', 'main_right.undo:accepted']);
    let { history } = await harness.call({ action: 'list' });
    let entries = new Map(history.map(entry => [entry.action, entry]));
    assert.equal(entries.size, 2);
    assert.equal(entries.get('apply').undoneBy, entries.get('undo').id);
  });

  it('keeps the owner settings next to it', async () => {
    harness.sg.setSettings({ workspaceLifecycle: { roots: ['/tmp/synthetic-root'], overrides: [], retentionDays: 9 } }, 'test');
    await harness.applied(RECONCILE);
    assert.deepEqual(lifecycle().roots, ['/tmp/synthetic-root']);
    assert.equal(lifecycle().retentionDays, 9);
  });

  it('refuses undo after a later change, a second undo, and an undo of an undo', async () => {
    let first = await harness.applied(RECONCILE);
    harness.sg.setSettings({ workspaceLifecycle: { ...lifecycle(), reconcileMinutes: 45 } }, 'owner');
    assert.equal((await harness.undo(first.recordId)).ok, false);
    assert.equal(lifecycle().reconcileMinutes, 45);
    let second = await harness.applied(RECONCILE);
    let undone = await harness.undo(second.recordId);
    assert.equal(undone.ok, true);
    assert.equal((await harness.undo(second.recordId)).ok, false);
    assert.equal((await harness.undo(undone.recordId)).ok, false);
    assert.equal(lifecycle().reconcileMinutes, 45);
  });

  it('refuses a preview whose value moved, a replayed one, an expired one and one of another task', async () => {
    let stale = await harness.call({ action: 'preview', ...RECONCILE });
    harness.sg.setSettings({ workspaceLifecycle: { ...lifecycle(), reconcileMinutes: 30 } }, 'owner');
    assert.equal((await harness.call({ action: 'apply', previewId: stale.previewId })).ok, false);
    assert.equal(lifecycle().reconcileMinutes, 30);

    let used = await harness.call({ action: 'preview', ...RECONCILE });
    assert.equal((await harness.call({ action: 'apply', previewId: used.previewId })).ok, true);
    assert.equal((await harness.call({ action: 'apply', previewId: used.previewId })).ok, false);

    let foreign = await harness.call({ action: 'preview', ...RECONCILE, value: 25 });
    let other = contextOf({ ...MAIN_CALLER, taskId: 'task-other-main' });
    assert.equal((await harness.call({ action: 'apply', previewId: foreign.previewId }, other)).ok, false);

    let late = await harness.call({ action: 'preview', ...RECONCILE, value: 26 });
    let now = Date.now();
    mock.method(Date, 'now', () => now + 6 * 60 * 1000);
    assert.equal((await harness.call({ action: 'apply', previewId: late.previewId })).ok, false);
    assert.equal(lifecycle().reconcileMinutes, 20);
    let reasons = harness.rows().filter(row => row.result === 'refused').map(row => row.reason);
    assert.deepEqual(reasons, ['changed_since', 'unknown_preview', 'foreign_preview', 'expired_preview']);
  });

  it('records an apply that throws as failed', async () => {
    let preview = await harness.call({ action: 'preview', ...RECONCILE });
    mock.method(harness.sg, 'setSettings', () => {
      throw new Error('disk full');
    });
    let result = await harness.call({ action: 'apply', previewId: preview.previewId });
    assert.equal(result.ok, false);
    let last = harness.rows().at(-1);
    assert.deepEqual([last.action, last.result, last.reason], ['main_right.apply', 'failed', 'error']);
  });
});

describe('MAIN cannot widen its rights or reach owner-only settings', () => {
  let ownerOnlyKeys = [
    'roots',
    'overrides',
    'retentionDays',
    'mainRights',
    'agentPortal',
    'anthropicGateway',
    'projectsRoot',
    'plugins',
    'credentials',
    'resourcePolicy',
    'activeResourceGroup',
    'modelGroups',
    'approvals',
    'auditGate',
    'runGuard',
    '__proto__',
    'constructor',
    'toString',
  ];
  for (let key of ownerOnlyKeys) {
    it(`refuses a settings preview on ${key}`, async () => {
      let answer = await harness.call({ action: 'preview', right: 'settings', key, value: 1 });
      assert.equal(answer.ok, false);
      assert.equal(answer.previewId, undefined);
    });
  }

  it('refuses mixed, nested and out-of-range values', async () => {
    let bad = [
      { ...RECONCILE, roots: ['/x'] },
      { ...RECONCILE, cardId: 'card-1' },
      JSON.parse('{"right":"settings","key":"reconcileMinutes","value":20,"__proto__":{"roots":[]}}'),
      { ...RECONCILE, key: ['reconcileMinutes'] },
      ...[{ roots: ['/x'] }, Number.NaN, Infinity, -1, 0.5e9, '20', null].map(value => ({ ...RECONCILE, value })),
    ];
    for (let args of bad) assert.equal((await harness.call({ action: 'preview', ...args })).ok, false);
    assert.equal(lifecycle().reconcileMinutes, undefined);
  });

  it('refuses rights, actions and fields outside the tables', async () => {
    let bad = [
      ...['__proto__', 'constructor', 'owner', 'agentPortal', undefined, ['settings']].map(right => ({ action: 'preview', ...RECONCILE, right })),
      { action: 'grant', right: 'settings' },
      { action: '__proto__' },
      { action: ['list'] },
      { action: 'list', right: 'settings' },
      { action: 'apply', previewId: 'x', roots: [] },
      { action: 'undo', recordId: 'x', key: 'reconcileMinutes' },
      { action: 'undo', recordId: 'not-a-record' },
      { action: 'undo', recordId: '__proto__' },
    ];
    for (let args of bad) assert.equal((await harness.call(args)).ok, false, JSON.stringify(args));
  });

  it('keeps the tables closed', () => {
    assert.deepEqual(Object.keys(MAIN_SETTING_KEYS), ['reconcileMinutes', 'diskLimitBytes']);
    for (let table of [MAIN_SETTING_KEYS, MAIN_RIGHTS, ...Object.values(MAIN_RIGHTS), ...Object.values(MAIN_RIGHTS).map(spec => spec.fields)]) {
      assert.equal(Object.isFrozen(table), true);
    }
  });

  it('refuses raw state writes to the rights records, whole-branch writes included', () => {
    for (let path of ['mainRights', '/mainRights/', 'mainRights/x/after', 'mainRights/x', '', '/']) {
      for (let op of ['set', 'merge', 'delete', 'replace']) {
        assert.equal(touchesLimitState([{ op, path, value: { mainRights: {} } }]), true, `${op} ${path}`);
      }
    }
  });

  it('never journals a requested value, key, field, action or right', async () => {
    let marker = 'secret-marker-4417';
    await harness.call({ action: 'preview', right: 'settings', key: marker, value: marker });
    await harness.call({ action: 'preview', right: marker });
    await harness.call({ action: marker });
    await harness.call({ action: 'list', [marker]: 1 });
    await harness.call({ action: 'apply', previewId: marker });
    await harness.call({ action: 'undo', recordId: marker });
    let rows = harness.rows();
    assert.equal(rows.length, 6);
    assert.ok(rows.every(row => row.result === 'refused'));
    assert.equal(JSON.stringify(rows).includes(marker), false);
  });
});
