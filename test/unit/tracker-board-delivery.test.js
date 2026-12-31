import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { reviewedDelivery } from '../../src/node/tracker-queue/board-delivery.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';
import { useMainCoordinator } from './fixtures/tracker-main-board.js';

const SHA = 'a'.repeat(40);
const NEXT = 'b'.repeat(64);
let board;

beforeEach(() => {
  board = createBoardHarness();
});

afterEach(async () => {
  await board.close();
  board.remove();
});

// A closed card's evidence, read from the same records a restarted board sees.
function closeReviewed(id, commits) {
  let { service, sg, clock } = board;
  let card = service.getCard(id);
  let proof = {
    runId: 'review-' + id,
    artifactRevision: 'revision-' + id,
    scopeRevision: scopeRevision(card),
  };
  let audit = {
    ...proof,
    status: 'passed',
    signedBy: 'code-reviewer',
    source: 'review_run',
    at: clock.value++,
  };
  let metadata = {
    ...card.metadata,
    commitDecision: {
      ...proof,
      at: clock.value++,
      ...(commits.length ? { decision: 'committed', commits } : { decision: 'no_commit', reason: 'Report only.' }),
    },
    releasedArtifactRevision: proof.artifactRevision,
    enteredColumnAt: clock.value++,
  };
  if (commits.length) {
    metadata.commitApproval = { artifactRevision: proof.artifactRevision, committedSha: commits.at(-1) };
    metadata.publication = { commits: commits.map(sha => ({ sha })) };
  }
  sg.set('workflowChecks/' + id, { cardId: id, checks: { audit } });
  sg.set('workflowCards/' + id, { ...card, metadata, columnId: 'done', lifecycle: 'idle' });
  return service.getCard(id);
}

describe('Tracker reads the board delivery for the reviewed work', () => {
  it('requires the latest audit of this run, scope and released artifact', () => {
    let { service, sg } = board;
    board.readyCard('work');
    let card = closeReviewed('work', [SHA]);
    let audit = sg.get('workflowChecks/work').checks.audit;
    assert.deepEqual(service.trackerDelivery(card), { commits: [SHA], noCommit: false });
    for (let change of [
      { runId: 'other-review' },
      { status: 'failed' },
      { signedBy: 'daemon' },
      { scopeRevision: 'earlier' },
      { artifactRevision: 'newer' },
    ]) {
      sg.set('workflowChecks/work/checks/audit', { ...audit, ...change });
      assert.equal(service.trackerDelivery(card), null, Object.keys(change)[0]);
    }
    sg.set('workflowChecks/work/checks/audit', audit);
    for (let change of [
      { releasedArtifactRevision: 'another-result' },
      { independentAudit: { status: 'changes_requested' } },
      { commitDecisionPending: { runId: 'new-review' } },
      { implementedByAgents: [audit.signedBy] },
    ]) {
      sg.set('workflowCards/work/metadata', { ...card.metadata, ...change });
      assert.equal(service.trackerDelivery(card), null, Object.keys(change)[0]);
    }
    sg.set('workflowCards/work', { ...card, acceptanceCriteria: ['Additional scope'] });
    assert.equal(service.trackerDelivery(card), null);
    sg.set('workflowCards/work', { ...card, columnId: 'quality-audit' });
    assert.equal(service.trackerDelivery(card), null);
  });

  it('requires complete published hashes and approval of the final commit on the reviewed artifact', () => {
    let { service, sg } = board;
    board.readyCard('work');
    let card = closeReviewed('work', [SHA, NEXT]);
    let { metadata } = card;
    assert.deepEqual(service.trackerDelivery(card), { commits: [SHA, NEXT], noCommit: false });
    for (let change of [
      { publication: { commits: [{ sha: NEXT }] } },
      { commitApproval: { ...metadata.commitApproval, committedSha: SHA } },
      { commitApproval: { ...metadata.commitApproval, artifactRevision: 'another' } },
    ]) {
      sg.set('workflowCards/work/metadata', { ...metadata, ...change });
      assert.equal(service.trackerDelivery(card), null, Object.keys(change)[0]);
    }
    for (let invalid of [SHA.slice(0, 12), '0'.repeat(40), 'z'.repeat(40)]) {
      assert.equal(service.trackerDelivery(closeReviewed('work', [invalid])), null, invalid);
    }
  });

  it('distinguishes a reviewed report from a no-commit decision contradicted by a landed commit', () => {
    let { service, sg } = board;
    board.readyCard('report');
    let report = closeReviewed('report', []);
    assert.deepEqual(service.trackerDelivery(report), { commits: [], noCommit: true });
    sg.set('workflowCards/report/metadata/commitDecision/commits', [SHA]);
    assert.equal(service.trackerDelivery(report), null);
    sg.set('workflowCards/report', report);
    sg.set('workflowCards/report/metadata/commitApproval', { committedSha: SHA });
    assert.equal(service.trackerDelivery(report), null);
  });
});

async function pendingTree() {
  let { service, sg, clock } = board;
  useMainCoordinator(board, 'site');
  let root = board.trackedCard('main', { taskId: 'T', revision: 1 });
  sg.set('workflowCards/main', {
    ...root,
    projectId: null,
    metadata: { ...root.metadata, mainRequest: true },
  });
  function turn(id) {
    sg.set('workflowRuns/' + id, {
      id,
      cardId: 'main',
      boardId: root.boardId,
      status: 'completed',
      roleRouting: { stage: 'orchestrate' },
      inputRevision: 1,
      startedAt: clock.value++,
      completedAt: clock.value++,
    });
  }
  turn('plan');
  for (let [parent, child] of [['main', 'project'], ['project', 'leaf']]) {
    let split = await service.decomposeWorkItem({
      cardId: parent,
      childColumnId: 'backlog',
      childItems: [{
        id: child,
        title: child,
        owner: 'orchestrator',
        projectId: 'site',
        acceptanceCriteria: ['Deliver'],
      }],
    });
    assert.equal(split.ok, true);
  }
  closeReviewed('leaf', [SHA]);
  closeReviewed('project', []);
  turn('report');
  sg.set('workflowCards/main/metadata/awaitingAcceptance', {
    runId: 'report',
    revision: 1,
    at: clock.value++,
    summary: 'Ready.',
  });
  let current = service.getCard('main');
  assert.ok(service.pendingResult(current));
  assert.deepEqual(service.trackerDelivery(current), { commits: [SHA], noCommit: false });
  return current;
}

describe('Tracker follows the recorded decomposition of the current MAIN result', () => {
  it('ignores a copied identity or broken link anywhere between MAIN and the delivering card', async () => {
    let { service, sg } = board;
    let root = await pendingTree();
    assert.equal(service.trackerDelivery({ ...root, version: root.version - 1 }), null);
    assert.equal(service.trackerDelivery({ ...root, createdAt: root.createdAt - 1 }), null);
    let parent = service.getCard('project');
    let leaf = service.getCard('leaf');
    for (let change of [
      { createdAt: parent.createdAt + 1 },
      { projectId: 'other' },
      { metadata: { ...parent.metadata, tracker: { taskId: 'another-row' } } },
    ]) {
      sg.set('workflowCards/project', { ...parent, ...change });
      assert.ok(service.pendingResult(root));
      assert.equal(service.trackerDelivery(root), null, Object.keys(change)[0]);
    }
    sg.set('workflowCards/project', parent);
    for (let change of [{ createdAt: leaf.createdAt + 1 }, { parentCardId: root.id }]) {
      sg.set('workflowCards/leaf', { ...leaf, ...change });
      assert.ok(service.pendingResult(root));
      assert.deepEqual(service.trackerDelivery(root), { commits: [], noCommit: true });
    }
  });

  it('excludes earlier work when the first turn of the current revision began after the split', async () => {
    let root = await pendingTree();
    board.sg.set('workflowRuns/plan/inputRevision', 0);
    assert.ok(board.service.pendingResult(root));
    assert.equal(board.service.trackerDelivery(root), null);
  });

  it('keeps a report from clearing Git when the other delivery has incomplete proof', async () => {
    let root = await pendingTree();
    board.sg.set('workflowCards/leaf/metadata/publication/commits', []);
    assert.equal(board.service.trackerDelivery(root), null);
  });
});

describe('Tracker accepts a landed approval whose revision differs from the decided artifact', () => {
  function landedCard(approvalRevision) {
    let card = {
      id: 'landed',
      title: 'Landed card',
      body: 'Work item.',
      acceptanceCriteria: ['Done'],
      metadata: {},
    };
    let proof = { runId: 'review-landed', artifactRevision: 'empty-revision', scopeRevision: scopeRevision(card) };
    return {
      ...card,
      metadata: {
        commitDecision: {
          ...proof,
          decision: 'committed',
          commits: [SHA],
          landedApprovalRevision: 'approval-revision',
          at: 1,
        },
        commitApproval: { artifactRevision: approvalRevision, committedSha: SHA },
        publication: { commits: [{ sha: SHA }] },
      },
    };
  }

  function auditFor(card) {
    return {
      runId: 'review-landed',
      status: 'passed',
      signedBy: 'code-reviewer',
      artifactRevision: 'empty-revision',
      scopeRevision: scopeRevision(card),
    };
  }

  it('reports the landed commit from the recorded decision, not from Git', () => {
    let card = landedCard('approval-revision');
    let verdict = { status: 'approved', artifactRevision: 'empty-revision' };
    assert.deepEqual(reviewedDelivery(card, auditFor(card), verdict), { commits: [SHA], noCommit: false });
  });

  it('refuses a landed decision whose approval names another revision than the recorded one', () => {
    let card = landedCard('some-other-revision');
    let verdict = { status: 'approved', artifactRevision: 'empty-revision' };
    assert.equal(reviewedDelivery(card, auditFor(card), verdict), null);
  });
});
