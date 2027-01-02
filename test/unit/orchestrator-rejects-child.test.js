// An orchestrator ends a part that it manages and no longer needs.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { PERSON_STOP } from '../../src/iso/workflow-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';
import { git, read, writeFiles } from '../setup/shared-copy-repo.js';
import { HUMAN, ROUTES, assertRefused, closeBoards, item, link, move, openBoard, projectTurn, split } from './fixtures/card-ordering-board.js';

afterEach(closeBoards);

const REASON = 'The changed files of the parent already contain this part.';
const FILE = 'src/page.js';
let reject = (cardId, extra = {}) => ({
  ...move(cardId, 'rejected'),
  reason: REASON,
  ...extra,
});
let eventsOf = (harness, id) => Object.values(harness.sg.get('workflowTransitions')).filter(event => event.cardId === id);
let queueOf = (harness, id) => Object.values(harness.sg.get('workflowQueueEntries') ?? {}).filter(entry => entry.cardId === id);

let turnOf = (harness, cardId) => ({
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
  verifiedTaskId: harness.runOf(cardId).taskIds[0],
});

function requestAudit(harness, cardId) {
  return harness.service.requestWorkflowStage({
    cardId,
    runId: harness.runOf(cardId).id,
    stage: 'audit',
    plan: 'Check the whole.',
  }, turnOf(harness, cardId));
}

// Project cards work in one shared copy of a repository, and `a` has changed its file there.
async function changedParent() {
  let harness = openBoard();
  let repo = path.join(harness.dir, 'shop');
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.name', 'Test'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  writeFiles(repo, {
    [FILE]: 'one\n',
  });
  git(['add', FILE], repo);
  git(['commit', '-qm', 'base'], repo);
  harness.sg.merge('projects/shop', {
    workingCopy: 'shared',
  });
  harness.service.updateWorkflowBoard({
    patch: {
      automation: {
        worktreeIsolation: true,
      },
    },
    actor: 'test',
    reason: 'test',
  });
  await split(harness, [item('a', 'shop', {
    files: [FILE],
  })]);
  await harness.call('task', move('a'));
  await harness.finish('task', 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
  await harness.finish('a', 'Change the page.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
  await harness.tick();
  let copy = harness.card('a').metadata.worktree.path;
  writeFiles(copy, {
    [FILE]: 'two\n',
  });
  await harness.finish('a', 'Changed.\nWORKFLOW_RESULT: completed');
  await harness.tick();
  return {
    ...harness,
    copy,
  };
}

describe('a required child waits for files its parent holds', () => {
  // The parent cannot be audited before the child, and the child cannot start before the commit of the parent.
  async function deadlock() {
    let harness = await changedParent();
    let result = await harness.call('a', {
      action: 'decompose',
      cardId: 'a',
      childItems: [item('part', 'shop', {
        files: [FILE],
      })],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    await harness.finish('a', 'Split.\nWORKFLOW_RESULT: needs_follow_up');
    await harness.tick();
    await harness.finish('part', 'Do it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.tick();
    assert.equal(harness.card('part').columnId, 'in-progress');
    assert.equal(queueOf(harness, 'part')[0].capacityWait.reason, 'file_claims');
    harness.clock.value += 2 * 3_600_000;
    await harness.service.reconcileTick.tickOnce();
    await harness.tick();
    assert.equal(harness.runOf('a').status, 'running');
    assert.equal(requestAudit(harness, 'a').reason, 'child_delivery_pending');
    return harness;
  }

  for (let route of ROUTES) {
    it(`lets the parent reject it and request its own audit in one turn, through ${route}`, async () => {
      let harness = await deadlock();
      let events = eventsOf(harness, 'part').length;
      let result = await harness.call('a', reject('part'), { route });
      assert.equal(result.ok, true, JSON.stringify(result));
      let part = harness.card('part');
      assert.equal(part.columnId, 'rejected');
      let { status, reason, by, byPerson } = part.metadata.resolution;
      assert.deepEqual([status, reason, by, byPerson], ['cancelled', REASON, 'mcp:orchestrator', false]);
      assert.deepEqual(queueOf(harness, 'part'), []);
      let added = eventsOf(harness, 'part').slice(events);
      assert.deepEqual(added.map(event => [event.actor, event.toColumnId, event.reason]), [['mcp:orchestrator', 'rejected', REASON]]);

      let again = await harness.call('a', reject('part', { reason: 'Once more.' }), { route });
      assert.deepEqual([again.ok, again.unchanged], [true, true], JSON.stringify(again));
      assert.deepEqual(harness.card('part'), part);
      assert.equal(eventsOf(harness, 'part').length, events + 1);

      assert.equal(requestAudit(harness, 'a').ok, true);
      await harness.finish('a', 'Audit the whole.\nWORKFLOW_RESULT: completed');
      await harness.tick();
      assert.equal(harness.runOf('a').roleRouting.stage, 'audit');
      let { prompt } = harness.pool.calls.at(-1);
      assert.ok(prompt.includes('Part part "Part part" was rejected'), prompt);
      assert.ok(prompt.includes(REASON));
      assert.equal(read(harness.copy, FILE), 'two\n');
    });
  }
});

describe('a rejection by an orchestrator', () => {
  async function unchanged(harness, caller, args, pattern, message) {
    let card = harness.card(args.cardId);
    let events = eventsOf(harness, args.cardId).length;
    for (let route of ROUTES) assertRefused(await harness.call(caller, args, { route }), pattern, message);
    assert.deepEqual(harness.card(args.cardId), card);
    assert.equal(eventsOf(harness, args.cardId).length, events);
  }

  it('ends a card below a global task for MAIN', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'shop'), item('b', 'docs')]);
    assert.equal((await harness.call('task', reject('b'))).ok, true);
    assert.equal(harness.card('b').columnId, 'rejected');
    assert.equal(harness.card('a').columnId, 'backlog');
  });

  it('needs a reason, and no force', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    for (let reason of [undefined, '', '  ']) await unchanged(harness, 'a', reject('b', { reason }), /Give a reason/, `${reason}`);
    let forced = await harness.service.requestWorkflowTransition(reject('b', { force: true }), turnOf(harness, 'a'));
    assert.match(forced.detail, /cannot force/);
    assert.equal(harness.card('b').columnId, 'backlog');
  });

  it('stays in the scope of the caller and leaves tasks alone', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    await unchanged(harness, 'a', reject('other'), /not yours to order/, 'another project');
    await unchanged(harness, 'a', reject('task'), /not yours to order/, 'the global task');
    harness.readyCard('alone', {
      projectId: 'shop',
      columnId: 'backlog',
    });
    await unchanged(harness, 'a', reject('alone'), /a task of its own/, 'a card without a parent');
  });

  it('leaves a card that runs, is paused, waits for the owner, was stopped by a person or is done', async () => {
    let cases = [
      [/has an active run/, harness => harness.sg.set('workflowRuns/run-b', {
        id: 'run-b',
        cardId: 'b',
        boardId: harness.board.id,
        status: 'running',
        taskIds: ['task-b'],
        startedAt: 1,
        roleRouting: {
          stage: 'execute',
          agent: 'worker',
        },
      })],
      [/is paused/, harness => harness.service.controlWorkItem({
        cardId: 'b',
        action: 'pause',
        reason: 'Paused.',
      }, HUMAN)],
      [/waits for the owner/, harness => harness.patchCard('b', {
        columnId: 'needs-decision',
      })],
      [/The owner stopped card b/, harness => harness.patchCard('b', {}, {
        orchestratorBlock: {
          cause: PERSON_STOP,
          detail: 'Stopped.',
          at: 1,
        },
      })],
      [/closed as done/, harness => harness.closeDone('b')],
    ];
    for (let [pattern, prepare] of cases) {
      let harness = openBoard();
      await projectTurn(harness);
      await prepare(harness);
      await unchanged(harness, 'a', reject('b'), pattern, `${pattern}`);
    }
  });

  it('leaves a card below a paused one', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'shop'), item('b', 'shop')]);
    harness.patchCard('a', {
      parentCardId: 'b',
    });
    await harness.service.controlWorkItem({
      cardId: 'b',
      action: 'pause',
      reason: 'Paused.',
    }, HUMAN);
    await unchanged(harness, 'task', reject('a'), /is paused/, 'paused above');
  });

  it('names the open cards below it and the open cards that wait for it', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    await harness.service.createWorkItem({
      ...item('below', 'shop'),
      parentCardId: 'b',
      columnId: 'backlog',
    });
    await unchanged(harness, 'a', reject('b'), /open cards below it: below\./, 'below');
    assert.equal((await harness.call('a', reject('below'))).ok, true);
    await harness.service.linkDependency(link('other', 'b'), HUMAN);
    await unchanged(harness, 'a', reject('b'), /Open cards wait for b: other\./, 'dependent');
    harness.closeDone('other');
    assert.equal((await harness.call('a', reject('b'))).ok, true);
  });

  it('is refused for a run of another stage', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    for (let stage of ['execute', 'audit']) {
      harness.sg.merge(`workflowRuns/${harness.runOf('a').id}`, {
        roleRouting: {
          stage,
          agent: 'orchestrator',
        },
      });
      await unchanged(harness, 'a', reject('b'), /Only a live orchestrator turn/, stage);
    }
  });

  it('leaves a card with changed or parked files, and parks or deletes nothing', async () => {
    let harness = await changedParent();
    await harness.finish('a', 'Rest.\nWORKFLOW_RESULT: needs_follow_up');
    await harness.service.orchestrateWorkItem({
      cardId: 'task',
      force: true,
    });
    assert.equal(harness.runOf('task').status, 'running');
    let copies = harness.sg.get('workflowSharedCopies');
    await unchanged(harness, 'task', reject('a'), /holds changed or undelivered work/, 'changed');
    assert.deepEqual(harness.sg.get('workflowSharedCopies'), copies);
    assert.equal(read(harness.copy, FILE), 'two\n');

    writeFiles(harness.copy, {
      [FILE]: 'one\n',
    });
    let [[id, record]] = Object.entries(copies);
    harness.sg.set(`workflowSharedCopies/${id}`, {
      ...record,
      claims: [],
      parked: [{
        cardId: 'a',
        branch: 'parked',
        commit: 'parked',
        paths: [FILE],
        at: 1,
      }],
    });
    await unchanged(harness, 'task', reject('a'), /holds changed or undelivered work/, 'parked');
  });

  it('leaves an executed card whose folder cannot prove that nothing changed', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    harness.sg.set('workflowRuns/run-b', {
      id: 'run-b',
      cardId: 'b',
      boardId: harness.board.id,
      status: 'completed',
      taskIds: ['task-b'],
      startedAt: 1,
      roleRouting: {
        stage: 'execute',
        agent: 'worker',
      },
    });
    await unchanged(harness, 'a', reject('b'), /holds changed or undelivered work/, 'outside Git');
  });

  it('decides again after the files were read', async () => {
    for (let [patch, pattern] of [
      [{ columnId: 'needs-decision' }, /waits for the owner/],
      [{ title: 'Changed' }, /The card changed/],
    ]) {
      let harness = openBoard();
      await projectTurn(harness);
      let pending = harness.service.requestWorkflowTransition(reject('b'), turnOf(harness, 'a'));
      harness.patchCard('b', patch);
      let card = harness.card('b');
      assert.match((await pending).detail, pattern);
      assert.deepEqual(harness.card('b'), card);
    }
  });

  it('makes an earlier passed audit of the whole stale', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let { id, createdAt, projectId } = harness.card('b');
    harness.patchCard('b', {
      parentCardId: 'a',
    });
    harness.patchCard('a', {}, {
      executionChildren: [{
        id,
        createdAt,
        projectId,
      }],
    });
    harness.sg.set('workflowChecks/a', {
      cardId: 'a',
      checks: {
        audit: {
          status: 'passed',
          at: harness.clock.value++,
        },
      },
    });
    assert.equal((await harness.call('a', reject('b'))).ok, true);
    await harness.tick();
    assert.equal(harness.sg.get('workflowChecks/a').checks.audit.status, 'stale');
  });

  it('follows the version the caller names', async () => {
    let harness = openBoard();
    await projectTurn(harness);
    let { version } = harness.card('b');
    let old = await harness.call('a', reject('b', { expectedVersion: version + 1 }));
    assert.equal(old.reason, 'version_conflict');
    assert.equal((await harness.call('a', reject('b', { expectedVersion: version }))).ok, true);
  });
});
