import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { reviewedCommitMessage } from '../../src/node/workflow-commit-gate.js';

const CARD_ID = 'card-svc-sub';
const TITLE = 'Update the vendored helper';
const SUBJECT = 'feat(lib): update the vendored helper';

// The board service with real git: a card worktree whose manifest lists a submodule. The audit is the board's own PASS on
// the content revision, and the commit goes through the service (commit_review, commit_card, complete_card).
describe('board service commits a reviewed submodule change (real git fixtures)', () => {
  let root;
  let repoRoot;
  let sg;
  let service;
  let card;
  let subDir;
  let now = 1000;
  let idSeq = 0;

  function git(args, cwd) {
    return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8' }).trim();
  }

  function identify(dir) {
    git(['config', 'user.name', 'Repo Owner'], dir);
    git(['config', 'user.email', 'owner@example.com'], dir);
  }

  function writeFile(dir, rel, contents) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), contents);
  }

  function heads() {
    return { parent: git(['rev-parse', 'HEAD'], card.path), submodule: git(['rev-parse', 'HEAD'], subDir) };
  }

  async function currentRevision() {
    return workingContentRevision(card.path, card.baseSha);
  }

  // The board's own PASS: a reviewer other than the implementer, on the revision the content has now.
  async function passAudit() {
    let revision = await currentRevision();
    sg.commit([{
      op: 'set',
      path: `workflowChecks/${CARD_ID}`,
      value: {
        schema: 'workflow-checks/v1',
        cardId: CARD_ID,
        checks: { audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision: revision, at: now } },
        updatedAt: now,
        updatedBy: 'test',
      },
    }], 'test:plant-pass');
    return revision;
  }

  function plantCard() {
    service.createOrUpdateCard({
      id: CARD_ID,
      title: TITLE,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    });
  }

  function moveToAudited(worktree) {
    let current = service.getCard(CARD_ID);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${CARD_ID}`,
        value: {
          ...current,
          columnId: 'commit-publish',
          lifecycle: 'idle',
          metadata: {
            ...current.metadata,
            executedByAgents: ['backend-engineer'],
            worktree,
            commitDecisionPending: { runId: `run-${CARD_ID}`, at: 950, owner: 'orchestrator' },
          },
        },
      },
      {
        op: 'set',
        path: `workflowRuns/run-${CARD_ID}`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${CARD_ID}`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: CARD_ID,
          status: 'completed',
          taskIds: [`task-${CARD_ID}`],
          startedAt: 900,
          updatedAt: 950,
          completedAt: 950,
          leaseOwner: 'code-reviewer',
        },
      },
    ], 'test:moved-to-audited');
  }

  function review(manifest, audit) {
    return service.reviewCardCommitForCard({
      cardId: CARD_ID,
      commitReview: { paths: manifest, message: { subject: SUBJECT, body: 'Changes the vendored helper.' } },
    }, {});
  }

  function commitCard(args = {}) {
    return service.commitCardForCard({ cardId: CARD_ID, ...args }, {});
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-sub-'));
    let libOrigin = path.join(root, 'lib-origin');
    repoRoot = path.join(root, 'repo');
    fs.mkdirSync(libOrigin);
    fs.mkdirSync(repoRoot);
    git(['init', '-q', '-b', 'main'], libOrigin);
    identify(libOrigin);
    writeFile(libOrigin, 'x.js', 'export const x = 1;\n');
    git(['add', '-A'], libOrigin);
    git(['commit', '-qm', 'lib base'], libOrigin);
    git(['init', '-q', '-b', 'main'], repoRoot);
    identify(repoRoot);
    writeFile(repoRoot, '.gitignore', '.agent-portal-worktrees/\n');
    writeFile(repoRoot, 'src/a.js', 'export const a = 1;\n');
    git(['add', '-A'], repoRoot);
    git(['commit', '-qm', 'base'], repoRoot);
    git(['submodule', 'add', '-q', libOrigin, 'vendor/lib'], repoRoot);
    git(['commit', '-qm', 'add the lib submodule'], repoRoot);

    sg = new StateGraph({
      snapshotPath: path.join(root, 'state.json'),
      walPath: path.join(root, 'state.wal'),
      chatsDir: path.join(root, 'chats'),
    });
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: repoRoot,
      proxyManager: { requestFromChild: async () => ({ content: [{ type: 'text', text: 'ok' }] }), chatWsServer: { taskChatMap: new Map() } },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' });
    plantCard();
    let worktreeRoot = path.join(repoRoot, '.agent-portal-worktrees');
    let { provisionWorktree } = await import('../../src/node/workflow-worktree.js');
    card = await provisionWorktree({ repoRoot, worktreeRoot, cardId: CARD_ID });
    git(['submodule', 'update', '--init', '-q'], card.path);
    subDir = path.join(card.path, 'vendor/lib');
    identify(card.path);
    identify(subDir);
    moveToAudited({ path: card.path, branch: card.branch, baseRef: 'main', baseSha: card.baseSha, repoRoot });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('commits the submodule first, the parent pin names it, and complete_card accepts the result', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    await passAudit();

    let reviewed = await review(['src/a.js', 'vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));
    assert.deepEqual(reviewed.leftOutside, []);
    assert.deepEqual(reviewed.paths, ['src/a.js', 'vendor/lib']);
    assert.deepEqual(reviewed.submodules, [{ path: 'vendor/lib', paths: ['x.js'] }]);

    let committed = await commitCard();
    assert.equal(committed.ok, true, JSON.stringify(committed));
    await passAudit();
    let subSha = git(['rev-parse', 'HEAD'], subDir);
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), subSha);
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], subDir), subSha);
    assert.equal(git(['log', '-1', '--format=%s'], subDir), SUBJECT);
    assert.equal(git(['show', '--name-only', '--format=', 'HEAD'], subDir), 'x.js');
    assert.equal(git(['log', '-1', '--format=%s'], card.path), SUBJECT);
    assert.equal(service.getCard(CARD_ID).metadata.commitApproval.submodules.length, 1);

    let done = await service.completeCard({ cardId: CARD_ID, reason: 'reviewed submodule change committed' }, {});
    assert.equal(done.ok, true, JSON.stringify(done));
  });

  it('refuses a submodule edit after the approval, and neither repository moves', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    await passAudit();
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));
    writeFile(subDir, 'x.js', 'export const x = 3;\n');
    let before = heads();

    let committed = await commitCard();
    assert.equal(committed.ok, false);
    assert.deepEqual(heads(), before);
  });

  it('refuses a stray submodule file the manifest does not name, and commits nothing', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    writeFile(subDir, 'notes.txt', 'left outside the manifest\n');
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    await passAudit();
    let before = heads();

    for (let manifest of [['src/a.js', 'vendor/lib/x.js'], ['src/a.js', 'vendor/lib']]) {
      let reviewed = await review(manifest);
      assert.equal(reviewed.ok, false);
      assert.equal(reviewed.committable, false);
      assert.match(reviewed.reason, /vendor\/lib\/notes\.txt/);
      assert.equal(reviewed.approval, undefined);
      let committed = await commitCard();
      assert.equal(committed.ok, false);
      assert.deepEqual(heads(), before);
    }
  });

  it('refuses a submodule edit made after the audit until a new audit, and the review says why', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    await passAudit();
    writeFile(subDir, 'x.js', 'export const x = 4;\n');
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, false);
    assert.match(reviewed.reason, /artifacts changed after the audit|no approved independent audit/);
  });

  it('refuses a committed file that became a repository with a committed .env, names it, and commits nothing', async () => {
    writeFile(card.path, 'src/new.js', 'export const n = 1;\n');
    await passAudit();
    let first = await review(['src/new.js']);
    assert.equal(first.committable, true, JSON.stringify(first));
    let committed = await commitCard();
    assert.equal(committed.ok, true, JSON.stringify(committed));

    let replaced = path.join(card.path, 'src/new.js');
    fs.rmSync(replaced);
    fs.mkdirSync(replaced);
    git(['init', '-q', '-b', 'main'], replaced);
    identify(replaced);
    writeFile(replaced, '.env', 'SECRET=1\n');
    git(['add', '-f', '--', '.env'], replaced);
    git(['commit', '-qm', 'leak'], replaced);
    await passAudit();
    let parentBefore = git(['rev-parse', 'HEAD'], card.path);

    let reviewed = await review(['src/new.js']);
    assert.equal(reviewed.committable, false, JSON.stringify(reviewed));
    assert.match(reviewed.reason, /src\/new\.js is a git repository the parent does not record as a submodule/);
    await commitCard();
    assert.equal(git(['rev-parse', 'HEAD'], card.path), parentBefore);
    assert.equal(git(['diff', '--cached', '--name-only'], card.path), '');
  });

  it('recovers a lost record of a landed submodule commit, names the submodule and records the pin', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    await passAudit();
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));
    let committed = await commitCard();
    assert.equal(committed.ok, true, JSON.stringify(committed));
    let subSha = git(['rev-parse', 'HEAD'], subDir);
    let parentSha = git(['rev-parse', 'HEAD'], card.path);

    let card0 = service.getCard(CARD_ID);
    let metadata = { ...card0.metadata, commitApproval: { ...card0.metadata.commitApproval, committedSha: undefined }, publication: undefined };
    sg.commit([{ op: 'set', path: `workflowCards/${CARD_ID}`, value: { ...card0, metadata } }], 'test:lose-record');
    await passAudit();

    let done = await service.completeCard({ cardId: CARD_ID, reason: 'recover the landed commit' }, {});
    assert.equal(done.ok, true, JSON.stringify(done));
    let recorded = service.getCard(CARD_ID).metadata.publication.commits.at(-1);
    assert.equal(recorded.sha, parentSha);
    assert.deepEqual(recorded.submodules.map(sub => [sub.path, sub.sha, sub.branch]), [['vendor/lib', subSha, card.branch]]);
    assert.equal(git(['rev-parse', 'HEAD'], subDir), subSha);
    assert.equal(git(['rev-parse', 'HEAD'], card.path), parentSha);
  });

  it('keeps a landed submodule commit when the parent commit fails, and a retry after a fresh audit completes', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    writeFile(card.path, 'src/a.js', 'export const a = 2;\n');
    await passAudit();
    let reviewed = await review(['src/a.js', 'vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));

    let hooksDir = path.resolve(card.path, git(['rev-parse', '--git-path', 'hooks'], card.path));
    fs.mkdirSync(hooksDir, { recursive: true });
    let hook = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    let failed = await commitCard();
    fs.rmSync(hook);
    assert.equal(failed.ok, false);
    let landed = git(['rev-parse', 'HEAD'], subDir);
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], subDir), landed);
    let parentBefore = git(['rev-parse', 'HEAD'], card.path);

    let { provisionWorktree } = await import('../../src/node/workflow-worktree.js');
    card = await provisionWorktree({ repoRoot, worktreeRoot: path.join(repoRoot, '.agent-portal-worktrees'), cardId: CARD_ID });
    assert.equal(git(['rev-parse', 'HEAD'], subDir), landed);

    await passAudit();
    let retried = await review(['src/a.js', 'vendor/lib']);
    assert.equal(retried.committable, true, JSON.stringify(retried));
    assert.deepEqual(retried.pinMoves.map(move => [move.path, move.to, move.paths]), [['vendor/lib', landed, ['x.js']]]);
    let committed = await commitCard();
    assert.equal(committed.ok, true, JSON.stringify(committed));
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), landed);
    assert.equal(git(['rev-parse', 'HEAD'], card.path) === parentBefore, false);

    writeFile(subDir, 'x.js', 'export const x = 3;\n');
    await passAudit();
    let next = await review(['vendor/lib/x.js']);
    assert.equal(next.committable, true, JSON.stringify(next));
    let onTop = await commitCard();
    assert.equal(onTop.ok, true, JSON.stringify(onTop));
    let top = git(['rev-parse', 'HEAD'], subDir);
    assert.notEqual(top, landed);
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), top);
    assert.equal(git(['rev-parse', `refs/heads/${card.branch}`], subDir), top);
  });

  it('refuses recovery when the parent pins a submodule commit with different content, and records nothing', async () => {
    writeFile(subDir, 'x.js', 'export const x = 2;\n');
    await passAudit();
    let reviewed = await review(['vendor/lib/x.js']);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));
    let approval = service.getCard(CARD_ID).metadata.commitApproval;
    let message = reviewedCommitMessage(approval, CARD_ID);
    let subBase = approval.submodules[0].baseSha;

    git(['checkout', '-q', '--detach', subBase], subDir);
    writeFile(subDir, 'x.js', 'export const x = 9;\n');
    git(['commit', '-qam', message.trim()], subDir);
    let evil = git(['rev-parse', 'HEAD'], subDir);
    git(['add', '--', 'vendor/lib'], card.path);
    git(['commit', '-qm', message.trim()], card.path);
    assert.equal(git(['rev-parse', 'HEAD:vendor/lib'], card.path), evil);
    git(['checkout', '-q', '--detach', subBase], subDir);
    git(['checkout', '-q', '--', 'x.js'], subDir);
    let revisionAfterEvil = await currentRevision();
    writeFile(subDir, 'x.js', 'export const x = 2;\n');

    let card0 = service.getCard(CARD_ID);
    let metadata = { ...card0.metadata, commitApproval: { ...approval, committedSha: undefined }, publication: undefined };
    sg.commit([{ op: 'set', path: `workflowCards/${CARD_ID}`, value: { ...card0, metadata } }], 'test:lose-record');
    await passAudit();
    let before = heads();
    let commitsBefore = service.getCard(CARD_ID).metadata.publication?.commits?.length ?? 0;

    let done = await service.completeCard({ cardId: CARD_ID, reason: 'should refuse' }, {});
    assert.equal(done.ok, false);
    assert.match(done.reason, /submodule vendor\/lib/);
    let committed = await commitCard();
    assert.equal(committed.ok, false);
    assert.equal(service.getCard(CARD_ID).metadata.publication?.commits?.length ?? 0, commitsBefore);
    assert.deepEqual(heads(), before);
  });

  function addNewSubmodule(name) {
    let origin = path.join(root, `${name}-origin`);
    fs.mkdirSync(origin);
    git(['init', '-q', '-b', 'main'], origin);
    identify(origin);
    writeFile(origin, 'y.js', 'export const y = 1;\n');
    git(['add', '-A'], origin);
    git(['commit', '-qm', `${name} base`], origin);
    git(['submodule', 'add', '-q', origin, `vendor/${name}`], card.path);
    identify(path.join(card.path, `vendor/${name}`));
  }

  function indexState() {
    return `${git(['ls-files', '--stage'], card.path)}\n${git(['diff', '--cached', '--name-only'], card.path)}`;
  }

  it('commits a new submodule added with git submodule add without staging in between, and complete_card accepts it', async () => {
    addNewSubmodule('two');
    await passAudit();
    let reviewed = await review(['.gitmodules', 'vendor/two']);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));

    let committed = await commitCard();
    assert.equal(committed.ok, true, JSON.stringify(committed));
    assert.equal(git(['rev-parse', 'HEAD:vendor/two'], card.path), git(['rev-parse', 'HEAD'], path.join(card.path, 'vendor/two')));
    await passAudit();
    let done = await service.completeCard({ cardId: CARD_ID, reason: 'reviewed new submodule committed' }, {});
    assert.equal(done.ok, true, JSON.stringify(done));
  });

  it('keeps the reviewed index when the parent commit fails in a hook, and a retry adds no second submodule commit', async () => {
    addNewSubmodule('three');
    let threeDir = path.join(card.path, 'vendor/three');
    writeFile(threeDir, 'y.js', 'export const y = 2;\n');
    await passAudit();
    let reviewed = await review(['.gitmodules', 'vendor/three/y.js']);
    assert.equal(reviewed.committable, true, JSON.stringify(reviewed));
    let staged = indexState();

    let hooksDir = path.resolve(card.path, git(['rev-parse', '--git-path', 'hooks'], card.path));
    fs.mkdirSync(hooksDir, { recursive: true });
    let hook = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    let failed = await commitCard();
    fs.rmSync(hook);
    assert.equal(failed.ok, false);
    assert.equal(indexState(), staged);
    let landed = git(['rev-parse', 'HEAD'], threeDir);
    let commitsBefore = git(['rev-list', '--count', 'HEAD'], threeDir);

    await passAudit();
    let retried = await review(['.gitmodules', 'vendor/three']);
    assert.equal(retried.committable, true, JSON.stringify(retried));
    let committed = await commitCard();
    assert.equal(committed.ok, true, JSON.stringify(committed));
    assert.equal(git(['rev-list', '--count', 'HEAD'], threeDir), commitsBefore);
    assert.equal(git(['rev-parse', 'HEAD:vendor/three'], card.path), landed);
  });
});
