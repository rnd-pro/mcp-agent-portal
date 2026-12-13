import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { checkpointPromptBlock } from '../../src/node/orchestration/turn-context.js';
import { projectOrchestratorKey } from '../../src/node/project-orchestrators.js';

const ROWS = [
  {
    id: 'T-A',
    title: 'Ship the pricing page',
    description: 'Monthly prices.',
    acceptance: 'Monthly prices are shown',
    project: 'site',
  },
  {
    id: 'T-B',
    title: 'Document the pricing API',
    description: 'Endpoints and fields.',
    project: 'docs',
  },
];

function cardVersions(sg) {
  return Object.fromEntries(Object.values(sg.get('workflowCards') ?? {}).map(card => [card.id, card.version]));
}

// MAIN and the project checkpoints survive a restart and a lost or damaged checkpoint: they are rebuilt from
// the journal, replaying is harmless, and nothing that already ran is started again.
describe('orchestration checkpoints: restore and rebuild', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestration-restore-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  it('rebuilds MAIN with the latest decision, its evidence and the open cross-project dependency', async () => {
    harness = createTrackerHarness({ rows: ROWS });
    await harness.poll();
    let { service } = harness;
    service.linkDependency({ cardId: 'tracker-t-a', dependsOn: [{ cardId: 'tracker-t-b' }] }, {});
    // The owner changes the acceptance of T-A: the earlier decision is superseded.
    harness.editRow('T-A', { acceptance: 'Monthly and yearly prices are shown' });
    await harness.settle();
    // T-A's orchestrate turn ends (its plan goes to execution); T-B is still running.
    await harness.finish('tracker-t-a', 'Plan: build the page after the API docs.');
    service.orchestration.consolidatePending();

    let main = structuredClone(service.orchestration.checkpoints.get('main'));
    let acceptance = main.decisions.filter(item => item.key === 'acceptance:T-A');
    assert.deepEqual(acceptance.map(item => [item.text, item.active]), [
      ['Monthly prices are shown', false],
      ['Monthly and yearly prices are shown', true],
    ]);
    assert.equal(acceptance[0].supersededBy, acceptance[1].id);
    assert.ok(acceptance[1].sources.some(source => source.endsWith('#row1@rev2')), 'the tracker row revision is the evidence');
    let dependency = main.dependencies.find(item => item.relation === 'depends_on');
    assert.deepEqual([dependency.from.taskId, dependency.to.taskId, dependency.crossProject, dependency.status], ['T-A', 'T-B', true, 'open']);

    let calls = harness.pool.calls.length;
    let versions = cardVersions(harness.sg);
    let journalSize = harness.events().length;

    // Repeated replay changes nothing.
    let again = service.orchestration.checkpoints.consolidate('main');
    assert.equal(again.replayed, 0);
    assert.equal(again.rebuilt, null);
    assert.deepEqual(again.checkpoint, main);

    // A lost or damaged checkpoint is rebuilt from the journal to the same state.
    harness.sg.commit([{ op: 'delete', path: 'orchestrationCheckpoints/main' }], 'test');
    let rebuilt = service.orchestration.checkpoints.consolidate('main');
    assert.equal(rebuilt.rebuilt, 'missing');
    assert.deepEqual(rebuilt.checkpoint, main);
    harness.sg.commit([{
      op: 'set',
      path: 'orchestrationCheckpoints/main',
      value: { ...main, applied: { ...main.applied, digest: 'tampered' }, decisions: [] },
    }], 'test');
    let repaired = service.orchestration.checkpoints.consolidate('main');
    assert.equal(repaired.rebuilt, 'digest_mismatch');
    assert.deepEqual(repaired.checkpoint, main);

    // A restart: the next process reloads the state and restores every checkpoint.
    await harness.close();
    let restarted = createTrackerHarness({ rows: ROWS, dir: harness.dir });
    harness = restarted;
    let mainAfter = restarted.service.orchestration.checkpoints.get('main');
    assert.deepEqual(mainAfter, main);
    let restore = restarted.service.orchestration.restore();
    assert.deepEqual(restore.map(item => [item.scope, item.replayed, item.rebuilt]).sort(), [
      ['main', 0, null],
      [projectOrchestratorKey({ projectId: 'docs' }), 0, null],
      [projectOrchestratorKey({ projectId: 'site' }), 0, null],
    ].sort());
    assert.equal(restarted.pool.calls.length, 0, 'no turn or stage started again');
    assert.deepEqual(cardVersions(restarted.sg), versions, 'no card changed');
    assert.equal(restarted.events().length, journalSize, 'nothing appended');
    assert.equal(calls, 2, 'two orchestrate turns and nothing else before the restart');
    assert.ok(mainAfter.pendingCallbacks.some(item => item.cardId === 'tracker-t-b'), 'the running turn of T-B is awaited, not restarted');

    // The restored context of the next MAIN turn carries the latest decision with its source and the open work.
    let block = checkpointPromptBlock(mainAfter, { allowanceTokens: 10_000, card: id => restarted.sg.get(`workflowCards/${id}`) });
    assert.match(block.text, /Monthly and yearly prices are shown/);
    assert.match(block.text, /#row1@rev2/);
    assert.match(block.text, /T-A waits for T-B in project docs/);
    assert.doesNotMatch(block.text.split('Completed and superseded')[0], /Monthly prices are shown \(/);

    // T-B finishes: MAIN resolves the dependency and T-A's project learns it from the journal.
    restarted.moveCard('tracker-t-b', 'done');
    restarted.service.orchestration.consolidatePending();
    let siteKey = projectOrchestratorKey({ projectId: 'site' });
    assert.equal(restarted.service.orchestration.checkpoints.get('main').dependencies.find(item => item.relation === 'depends_on').status, 'resolved');
    restarted.service.orchestration.consolidatePending();
    assert.equal(restarted.service.orchestration.checkpoints.get(siteKey).dependencies.find(item => item.relation === 'depends_on').status, 'resolved');
  });

  it('resolves a cross-project dependency on a child card when the child closes', async () => {
    harness = createTrackerHarness({ rows: ROWS });
    await harness.poll();
    let { service } = harness;
    service.createOrUpdateCard({
      id: 'docs-child',
      title: 'Document one endpoint',
      body: 'One endpoint.',
      columnId: 'ready',
      projectId: 'docs',
      parentCardId: 'tracker-t-b',
      acceptanceCriteria: ['The endpoint is documented'],
      actor: 'test',
    });
    service.linkDependency({ cardId: 'tracker-t-a', dependsOn: [{ cardId: 'docs-child' }] }, {});
    service.orchestration.consolidatePending();
    let onChild = checkpoint => checkpoint.dependencies.find(item => item.to.cardId === 'docs-child');
    assert.equal(onChild(service.orchestration.checkpoints.get('main')).status, 'open');

    harness.moveCard('docs-child', 'done');
    service.orchestration.consolidatePending();
    assert.equal(onChild(service.orchestration.checkpoints.get('main')).status, 'resolved', 'MAIN sees the child close');
    service.orchestration.consolidatePending();
    let siteKey = projectOrchestratorKey({ projectId: 'site' });
    assert.equal(onChild(service.orchestration.checkpoints.get(siteKey)).status, 'resolved', 'the dependent project learns it from MAIN');
    assert.equal(service.orchestration.checkpoints.get('main').chains['docs-child'], undefined, 'MAIN keeps root chains only');
  });

  it('completes a tracker Related link when the other task arrives and tells both projects (4E.8)', async () => {
    harness = createTrackerHarness({ rows: [{ ...ROWS[0], related: 'T-B' }] });
    await harness.poll();
    let { service } = harness;
    let mainLink = () => service.orchestration.checkpoints.get('main').dependencies.find(item => item.key === 'T-A->T-B');
    assert.deepEqual([mainLink().relation, mainLink().to.cardId, mainLink().status], ['related', null, 'open'], 'T-B has no card yet');

    // T-B reaches the tracker later, in another project.
    fs.writeFileSync(harness.file, JSON.stringify({
      rows: [
        ...harness.readRows(),
        {
          assignee: 'w1',
          status: 'Ready',
          claim: '',
          session: '',
          notification: '',
          output: '',
          ...ROWS[1],
        },
      ],
    }));
    await harness.poll();
    service.orchestration.consolidatePending();
    assert.deepEqual([mainLink().to.cardId, mainLink().to.projectId, mainLink().crossProject], ['tracker-t-b', 'docs', true]);
    let main = service.orchestration.checkpoints.get('main');
    assert.equal(main.dependencies.some(item => item.counterpart), false, 'MAIN keeps the original link only');
    let siteKey = projectOrchestratorKey({ projectId: 'site' });
    let docsKey = projectOrchestratorKey({ projectId: 'docs' });
    assert.equal(service.orchestration.checkpoints.get(siteKey).dependencies.find(item => item.key === 'T-A->T-B').to.cardId, 'tracker-t-b');
    let counterpart = service.orchestration.checkpoints.get(docsKey).dependencies.find(item => item.key === 'T-B->T-A');
    assert.deepEqual([counterpart.relation, counterpart.counterpart, counterpart.status, counterpart.to.projectId], ['related', true, 'open', 'site']);
    let block = checkpointPromptBlock(service.orchestration.checkpoints.get(docsKey), { allowanceTokens: 10_000, card: id => harness.sg.get(`workflowCards/${id}`) });
    assert.match(block.text, /Related: T-B relates to T-A in project site/, 'the docs orchestrator learns the link');

    // A repeated pass appends nothing; T-B closes and both projects see the link closed.
    let journalSize = harness.events().length;
    service.orchestration.consolidatePending();
    await harness.poll();
    assert.equal(harness.events().length, journalSize);
    harness.moveCard('tracker-t-b', 'done');
    service.orchestration.consolidatePending();
    service.orchestration.consolidatePending();
    assert.equal(mainLink().status, 'resolved');
    assert.equal(service.orchestration.checkpoints.get(siteKey).dependencies.find(item => item.key === 'T-A->T-B').status, 'resolved');
    assert.equal(service.orchestration.checkpoints.get(docsKey).dependencies.find(item => item.key === 'T-B->T-A').status, 'resolved');
  });

  it('replays the events a crashed process committed after its last consolidation, once', async () => {
    harness = createTrackerHarness({ rows: [ROWS[0]] });
    await harness.poll();
    let siteKey = projectOrchestratorKey({ projectId: 'site' });
    let before = harness.service.orchestration.checkpoints.get(siteKey);
    // The turn ends and the reconcile commits, but the process dies before it consolidates.
    harness.service.orchestration.detach();
    let run = harness.runOf('tracker-t-a');
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowTransitions/runtime-crash-${run.id}`,
        value: {
          id: `runtime-crash-${run.id}`,
          eventType: 'runtime',
          boardId: run.boardId,
          cardId: 'tracker-t-a',
          fromColumnId: 'in-progress',
          toColumnId: 'in-progress',
          actor: 'daemon',
          mode: 'auto',
          status: 'accepted',
          sideEffects: [{ type: 'runtime_reconcile', runId: run.id, status: 'completed' }],
          createdAt: harness.clock.value++,
        },
      },
    ], 'test');
    assert.deepEqual(harness.service.orchestration.checkpoints.get(siteKey), before);
    await harness.close();

    harness = createTrackerHarness({ rows: [ROWS[0]], dir: harness.dir });
    let restored = harness.service.orchestration.checkpoints.get(siteKey);
    assert.equal(restored.applied.seq, before.applied.seq + 1, 'the unseen event is folded once at start');
    assert.equal(restored.chains['tracker-t-a'].lastResult.status, 'completed');
    assert.deepEqual(restored.pendingCallbacks, [], 'the finished run is no longer awaited');
    let second = harness.service.orchestration.restore().find(item => item.scope === siteKey);
    assert.equal(second.replayed, 0);
    assert.equal(harness.pool.calls.length, 0);
  });
});
