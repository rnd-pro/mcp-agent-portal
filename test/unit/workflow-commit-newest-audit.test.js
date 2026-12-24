import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { decidingAudit } from '../../src/node/card-audits.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';

const CARD_ID = 'card-newest-audit';
const OTHER_REVISION = 'another-revision';

// The newest audit on the revision decides whether commit_review and commit_card take it as reviewed, whoever asked for
// it. The board service with a real repository: a refused card has the same HEAD as before.
describe('the newest audit decides about a reviewed commit (real git fixtures)', () => {
  let root;
  let sg;
  let service;
  let worktree;
  let revision;

  let git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  let head = () => git(['rev-parse', 'HEAD'], worktree.path);

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'newest-audit-')));
    let repoRoot = path.join(root, 'repo');
    fs.mkdirSync(repoRoot);
    git(['init', '-q', '-b', 'main'], repoRoot);
    git(['config', 'user.name', 'Repo Owner'], repoRoot);
    git(['config', 'user.email', 'owner@example.com'], repoRoot);
    fs.writeFileSync(path.join(repoRoot, 'a.js'), 'export const a = 1;\n');
    git(['add', '-A'], repoRoot);
    git(['commit', '-qm', 'base'], repoRoot);
    worktree = {
      path: path.join(root, 'card'),
      branch: `agent-portal/${CARD_ID}`,
      baseRef: 'main',
      baseSha: git(['rev-parse', 'HEAD'], repoRoot),
      repoRoot,
    };
    git(['worktree', 'add', '-q', '-b', worktree.branch, worktree.path], repoRoot);
    fs.writeFileSync(path.join(worktree.path, 'a.js'), 'export const a = 2;\n');
    revision = await workingContentRevision(worktree.path, worktree.baseSha);
    sg = new StateGraph({
      snapshotPath: path.join(root, 'state.json'),
      walPath: path.join(root, 'state.wal'),
      chatsDir: path.join(root, 'chats'),
    });
    let now = 1000;
    let ids = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++ids}`,
      projectRoot: repoRoot,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    service.createOrUpdateCard({
      id: CARD_ID,
      title: 'Raise the constant',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function audits({ owner = null, board = null, run = null, checkedAt = null }) {
    let card = service.getCard(CARD_ID);
    let metadata = { ...card.metadata };
    for (let name of ['independentAudit', 'commitApproval', 'commitManifest']) delete metadata[name];
    let ownerAudit = owner && {
      id: 'audit-1',
      taskId: 'task-audit',
      artifactRevision: revision,
      scopeRevision: scopeRevision(card),
      requestedAt: 50,
      ...owner,
    };
    let ops = [{
      op: 'set',
      path: `workflowCards/${CARD_ID}`,
      value: {
        ...card,
        columnId: 'commit-publish',
        metadata: {
          ...metadata,
          worktree,
          executedByAgents: ['backend-engineer'],
          ...(ownerAudit ? { independentAudit: ownerAudit } : {}),
        },
      },
    }, {
      op: 'set',
      path: `workflowChecks/${CARD_ID}`,
      value: {
        cardId: CARD_ID,
        checks: board ? { audit: { signedBy: 'code-reviewer', artifactRevision: revision, ...board } } : {},
        updatedAt: checkedAt,
      },
    }, {
      op: 'set',
      path: 'workflowRuns/run-audit',
      value: {
        id: 'run-audit',
        boardId: DEFAULT_WORKFLOW_BOARD_ID,
        cardId: CARD_ID,
        status: 'completed',
        startedAt: 10,
        updatedAt: 20,
        completedAt: 20,
        roleRouting: { stage: 'audit' },
        ...run,
      },
    }];
    sg.commit(ops, 'test:audits');
  }

  let review = () => service.reviewCardCommitForCard({
    cardId: CARD_ID,
    commitReview: { paths: ['a.js'], message: { subject: 'feat(lib): raise the constant' } },
  }, {});
  let commit = () => service.commitCardForCard({ cardId: CARD_ID }, {});

  const REFUSED = {
    'an owner approval before a failed board audit': { owner: { status: 'approved', completedAt: 100 }, board: { status: 'failed', at: 200 } },
    'an owner approval before a board audit that went stale': { owner: { status: 'approved', completedAt: 100 }, board: { status: 'stale', at: 200, artifactRevision: undefined } },
    'a board pass before an owner audit that asks for changes': { owner: { status: 'changes_requested', completedAt: 200 }, board: { status: 'passed', at: 100 } },
    'a board pass before an owner audit without a verdict': { owner: { status: 'failed', completedAt: 200 }, board: { status: 'passed', at: 100 } },
    'a board pass before a change of the scope': { owner: { status: 'stale', completedAt: 90, staleAt: 200 }, board: { status: 'passed', at: 100 } },
    'a board pass while an owner audit runs': { owner: { status: 'running' }, board: { status: 'passed', at: 100 } },
    'an owner approval before the last write of an undated failure': {
      owner: { status: 'approved', completedAt: 100 }, board: { status: 'failed' }, checkedAt: 200,
    },
    'an owner approval while a board audit runs': { owner: { status: 'approved', completedAt: 100 }, run: { status: 'running', completedAt: null } },
  };
  const ACCEPTED = {
    'an owner approval after the last write of an undated failure': {
      owner: { status: 'approved', completedAt: 200 }, board: { status: 'failed' }, checkedAt: 100,
    },
    'a board pass after a failed owner audit': { owner: { status: 'changes_requested', completedAt: 100 }, board: { status: 'passed', at: 200 } },
    'an owner approval after a failed board audit': { owner: { status: 'approved', completedAt: 200 }, board: { status: 'failed', at: 100 } },
    'an owner approval alone': { owner: { status: 'approved', completedAt: 100 } },
    'an owner approval, and a later failure on another revision': {
      owner: { status: 'approved', completedAt: 100 },
      board: { status: 'failed', at: 200, artifactRevision: OTHER_REVISION },
    },
    'a board pass, and a later owner refusal of another revision': {
      owner: { status: 'changes_requested', completedAt: 200, artifactRevision: OTHER_REVISION },
      board: { status: 'passed', at: 100 },
    },
  };

  for (let [name, state] of Object.entries(REFUSED)) {
    it(`refuses ${name}, in the review and in the commit`, async () => {
      let before = head();
      audits(state);
      let reviewed = await review();
      assert.equal(reviewed.ok, false);
      assert.match(reviewed.reason, /no approved independent audit of this card \(the newest one: /);
      // An approval stored before the later audit is not used either.
      audits(ACCEPTED['an owner approval alone']);
      assert.equal((await review()).ok, true);
      let { commitApproval, commitManifest } = service.getCard(CARD_ID).metadata;
      audits(state);
      let card = service.getCard(CARD_ID);
      sg.commit([{
        op: 'set',
        path: `workflowCards/${CARD_ID}`,
        value: { ...card, metadata: { ...card.metadata, commitApproval, commitManifest } },
      }], 'test:stored-approval');
      let committed = await commit();
      assert.deepEqual([committed.ok, committed.error], [false, 'approval_stale']);
      assert.match(committed.reason, /no approved independent audit/);
      assert.equal(head(), before);
    });
  }

  for (let [name, state] of Object.entries(ACCEPTED)) {
    it(`commits after ${name}`, async () => {
      let before = head();
      audits(state);
      let reviewed = await review();
      assert.equal(reviewed.ok, true, reviewed.reason);
      let committed = await commit();
      assert.equal(committed.ok, true, committed.reason);
      assert.equal(git(['rev-parse', 'HEAD^'], worktree.path), before);
    });
  }

  it('refuses an approval of an older revision for the present content', async () => {
    audits({ owner: { status: 'approved', completedAt: 100, artifactRevision: OTHER_REVISION } });
    assert.match((await review()).reason, /the artifacts changed after the audit/);
  });
});

describe('the audit that decides about a card', () => {
  let approval = { status: 'approved', source: 'board', artifactRevision: 'r', at: 5 };
  let deciding = input => decidingAudit({ card: {}, check: undefined, runs: [], approvals: [approval], revision: 'r', ...input });

  it('is the refusal of two at the same time', () => {
    assert.equal(deciding({ check: { status: 'failed', artifactRevision: 'r', at: 5 } }).status, 'failed');
    assert.equal(deciding({ check: { status: 'failed', artifactRevision: 'r', at: 4 } }), approval);
  });

  it('is a refusal without a time, unless the approval came after the last write of the checks', () => {
    let check = { status: 'failed', artifactRevision: 'r' };
    assert.equal(deciding({ check, checkedAt: 4 }), approval);
    assert.equal(deciding({ check, checkedAt: 5 }).status, 'failed');
    assert.equal(deciding({ check, checkedAt: 6 }).status, 'failed');
    assert.equal(deciding({ check }).status, 'failed', 'nothing is known');
    assert.equal(deciding({ check: { ...check, at: 6 }, checkedAt: 4 }).status, 'failed', 'its own time counts first');
    assert.equal(deciding({ check, checkedAt: 6, approvals: [{ ...approval, at: 0 }] }).status, 'failed');
  });

  it('is no other run, no ended audit run and no approval of another revision', () => {
    let runs = [
      { status: 'running', routing: { stage: 'execute' } },
      { status: 'failed', routing: { stage: 'audit' } },
    ];
    assert.equal(deciding({ runs }), approval);
    assert.equal(deciding({ revision: 'another' }), null);
  });
});
