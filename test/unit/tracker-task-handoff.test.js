// A task assigned to another worker: the claim stays until the work here has stopped and is saved on a remote.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { REASSIGNED_PAUSE_REASON, TRACKER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal } from '../../src/node/server/principal.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const ROOT = 'tracker-t-1';
const BRANCH = 'feat/page';

let harnesses = [];

afterEach(async () => {
  let opened = harnesses;
  harnesses = [];
  for (let harness of opened) await harness.close();
  for (let harness of opened) harness.remove();
});

function open(options = {}) {
  let harness = createTrackerHarness({
    rows: [
      {
        id: 'T-1',
        title: 'Write the page',
        description: 'One page.',
      },
    ],
    stageField: 'stage',
    ...options,
  });
  harnesses.push(harness);
  return harness;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

// A checkout of a temporary bare repository on a development branch.
function checkoutIn(dir) {
  let remote = path.join(dir, 'remotes', 'site.git');
  let main = path.join(dir, 'site');
  let own = path.join(dir, 'copies', 'page');
  fs.mkdirSync(remote, { recursive: true });
  git(remote, 'init', '--bare', '--initial-branch=main');
  git(dir, 'clone', remote, main);
  git(main, 'switch', '-c', 'main');
  fs.writeFileSync(path.join(main, 'index.html'), 'first\n');
  git(main, 'add', 'index.html');
  git(main, 'commit', '-m', 'first');
  git(main, 'push', 'origin', 'main');
  git(main, 'worktree', 'add', '-b', BRANCH, own);
  return {
    remote,
    main,
    own,
    base: git(own, 'rev-parse', 'HEAD'),
  };
}

function record(harness, cardId, metadata) {
  let card = harness.service.getCard(cardId);
  harness.sg.commit([
    {
      op: 'set',
      path: `workflowCards/${cardId}`,
      value: {
        ...card,
        metadata: {
          ...card.metadata,
          ...metadata,
        },
      },
    },
  ], 'test');
}

function recordCheckout(harness, repo, cardId = ROOT) {
  record(harness, cardId, {
    worktree: {
      path: repo.own,
      branch: BRANCH,
      baseRef: 'main',
      baseSha: repo.base,
      repoRoot: repo.main,
    },
  });
}

function commitPage(repo) {
  fs.writeFileSync(path.join(repo.own, 'page.html'), 'page\n');
  git(repo.own, 'add', 'page.html');
  git(repo.own, 'commit', '-m', 'page');
  return git(repo.own, 'rev-parse', 'HEAD');
}

async function reassigned(harness, repo) {
  await harness.poll();
  if (repo) recordCheckout(harness, repo);
  await harness.suspend(ROOT);
  harness.editRow('T-1', { assignee: 'w2' });
  return harness.poll();
}

function tokenOf(harness) {
  return harness.row('T-1').claim.match(/#(\S+)/)?.[1] ?? null;
}

function pauses(harness, cardId = ROOT) {
  return harness.service.getCard(cardId).blockers;
}

function assertNoPaths(harness) {
  assert.ok(!harness.row('T-1').notification.includes(harness.dir), harness.row('T-1').notification);
}

describe('handoff of a task on a changed assignee', () => {
  it('keeps and renews the claim until a running child has stopped, also over a restart', async () => {
    let harness = open();
    useMainCoordinator(harness, 'shop');
    await harness.poll();
    await harness.service.decomposeWorkItem({
      cardId: ROOT,
      childColumnId: 'ready',
      childItems: [
        {
          id: 'kid',
          title: 'Child kid',
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        },
      ],
    }, AGENT);
    await harness.finish(ROOT, 'WAIT_FOR: kid | the child\nWORKFLOW_RESULT: completed');
    await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(harness.runOf('kid').status, 'running');
    let token = tokenOf(harness);
    let first = harness.row('T-1').claim;

    harness.editRow('T-1', { assignee: 'w2', status: 'Ready' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['reassignment']);
    assert.equal(tokenOf(harness), token);
    assert.equal(harness.runOf('kid').status, 'paused');
    assert.ok(pauses(harness, 'kid').includes(REASSIGNED_PAUSE_REASON));
    assert.match(harness.row('T-1').notification, /running work has stopped/);

    await harness.close();
    let again = open({ dir: harness.dir });
    assert.deepEqual((await again.poll(40 * 60_000)).events, [], 'the event is applied once');
    assert.equal(tokenOf(again), token);
    assert.notEqual(again.row('T-1').claim, first, 'the claim is renewed');
    assert.equal(again.row('T-1').status, 'Ready', 'the status belongs to the owner');

    await again.suspend('kid');
    await again.poll();
    assert.equal(again.row('T-1').claim, '');
    assert.equal(again.row('T-1').stage, 'Released');
    assert.equal(again.pool.calls.length, 0, 'no turn starts');
  });

  it('holds the claim while the stop of a run is not confirmed', async () => {
    let harness = open();
    await harness.poll();
    let run = harness.runOf(ROOT);
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowRuns/${run.id}`,
        value: {
          ...run,
          stopRequest: {
            action: 'stop',
            at: 1,
            personDueAt: 1,
            state: 'unconfirmed',
            taskIds: run.taskIds,
            error: 'no answer',
            processes: [],
          },
        },
      },
    ], 'test');
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    await harness.poll();
    assert.ok(tokenOf(harness));
    assert.match(harness.row('T-1').notification, /not confirmed.*Write the page/s);
  });

  it('releases after a restart when the worker of a paused run is proven lost', async () => {
    let harness = open();
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    let [id] = harness.runOf(ROOT).taskIds;
    harness.sg.commit([
      {
        op: 'set',
        path: `tasks/${id}`,
        value: {
          id,
          status: 'lost',
          continuity: {
            outcome: 'lost',
          },
        },
      },
    ], 'test');
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
  });

  it('looks only at the declared files of a card that worked in a folder of others', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    await harness.poll();
    await harness.suspend(ROOT);
    let run = harness.runOf(ROOT);
    let write = metadata => {
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowRuns/${run.id}`,
          value: {
            ...run,
            ...harness.runOf(ROOT),
            routing: {
              stage: 'execute',
            },
            roleRouting: {
              stage: 'execute',
            },
            workingDir: repo.main,
          },
        },
      ], 'test');
      record(harness, ROOT, metadata);
    };
    write({ files: ['mine.html'] });
    fs.writeFileSync(path.join(repo.main, 'other.html'), 'other\n');
    fs.writeFileSync(path.join(repo.main, 'mine.html'), 'mine\n');
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    assert.match(harness.row('T-1').notification, /site, branch main: 1 uncommitted file \("mine\.html"\)/);
    write({ files: [] });
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
    assert.match(harness.row('T-1').notification, /files of this task there are not recorded/);
  });

  it('settles an edited project before a returned task goes on', async () => {
    let harness = open();
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w1', project: 'docs' });
    assert.deepEqual((await harness.poll()).events, []);
    assert.equal(harness.runOf(ROOT).status, 'paused');
    assert.ok(tokenOf(harness));
    let settled = await harness.poll(1_500);
    assert.deepEqual(settled.events.map(item => item.kind), ['requirement_change', 'handoff_cancelled']);
    assert.deepEqual(pauses(harness), []);
  });

  it('releases clean and pushed work at once with the facts', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let sha = commitPage(repo);
    git(repo.own, 'push', 'origin', BRANCH);
    let calls = harness.pool.calls.length + 1;
    await reassigned(harness, repo);
    let row = harness.row('T-1');
    assert.equal(row.claim, '');
    assert.match(row.notification, /^Released by w1@inst-1: reassigned to w2\. Unfinished work \(WIP\)/);
    assert.match(row.notification, new RegExp(`site, branch ${BRANCH}, commit ${sha.slice(0, 12)}, pushed`));
    assert.match(row.notification, /Open work: Write the page/);
    assert.match(row.notification, /No test results recorded/);
    assertNoPaths(harness);
    assert.equal(harness.pool.calls.length, calls, 'no model turn');
  });

  it('names recorded checks in the release note', async () => {
    let harness = open();
    await harness.poll();
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowChecks/${ROOT}`,
        value: {
          cardId: ROOT,
          checks: {
            tests: 'passed',
            lint: 'failed',
          },
        },
      },
    ], 'test');
    await harness.suspend(ROOT);
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    assert.match(harness.row('T-1').notification, /Recorded checks: Write the page: tests passed, lint failed/);
  });

  it('keeps the claim for uncommitted work, says who must act, and releases once it is saved', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.own, 'page.html'), 'draft\n');
    await reassigned(harness, repo);
    let calls = harness.pool.calls.length;
    let row = harness.row('T-1');
    assert.ok(tokenOf(harness));
    assert.equal(row.status, 'In progress');
    assert.match(row.notification, /site, branch feat\/page: 1 uncommitted file \("page\.html"\)/);
    assert.match(row.notification, /w1@inst-1 must/);
    assertNoPaths(harness);
    await harness.poll();
    assert.equal(harness.alerts.filter(alert => alert.reason === 'handoff_blocked').length, 1);
    assert.equal(fs.readFileSync(path.join(repo.own, 'page.html'), 'utf8'), 'draft\n');
    assert.equal(git(repo.own, 'status', '--porcelain'), '?? page.html', 'the inspection only reads');

    let sha = commitPage(repo);
    await harness.poll();
    assert.ok(tokenOf(harness), 'a commit on no remote is not handed over');
    assert.match(harness.row('T-1').notification, /1 commit on no remote/);
    git(repo.own, 'push', 'origin', BRANCH);
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
    assert.ok(harness.row('T-1').notification.includes(sha.slice(0, 12)));
    assert.equal(harness.pool.calls.length, calls, 'no repeated turns');
  });

  it('keeps the claim when the remote refused the push', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    commitPage(repo);
    fs.writeFileSync(path.join(repo.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    assert.throws(() => git(repo.own, 'push', 'origin', BRANCH));
    await reassigned(harness, repo);
    await harness.poll();
    assert.ok(tokenOf(harness));
    assert.match(harness.row('T-1').notification, /1 commit on no remote/);
  });

  it('keeps the claim when a recorded checkout cannot be read', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.rmSync(path.join(repo.own, '.git'));
    await reassigned(harness, repo);
    assert.ok(tokenOf(harness));
    assert.match(harness.row('T-1').notification, /cannot be read/);
    assertNoPaths(harness);
  });

  it('keeps the claim while a pinned submodule commit is on no remote', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let part = path.join(repo.own, 'part');
    git(harness.dir, 'clone', repo.remote, part);
    fs.writeFileSync(path.join(part, 'part.txt'), 'part\n');
    git(part, 'add', 'part.txt');
    git(part, 'commit', '-m', 'part');
    git(repo.own, 'update-index', '--add', '--cacheinfo', `160000,${git(part, 'rev-parse', 'HEAD')},part`);
    git(repo.own, 'commit', '-m', 'pin');
    git(repo.own, 'push', 'origin', BRANCH);
    await reassigned(harness, repo);
    assert.ok(tokenOf(harness));
    assert.match(harness.row('T-1').notification, /submodule "part" has 1 commit on no remote/);
    git(part, 'push', 'origin', 'HEAD:refs/heads/feat/part');
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
  });

  it('releases a task whose card was removed', async () => {
    let harness = open();
    await harness.poll();
    await harness.suspend(ROOT);
    harness.sg.commit([
      {
        op: 'delete',
        path: `workflowCards/${ROOT}`,
      },
    ], 'test');
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
  });

  it('checks the branch of a removed checkout', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    commitPage(repo);
    git(repo.main, 'worktree', 'remove', repo.own);
    await reassigned(harness, repo);
    assert.match(harness.row('T-1').notification, /1 commit on no remote/);
    git(repo.main, 'push', 'origin', BRANCH);
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
  });

  it('counts only the files of the card in a shared copy', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    await harness.poll();
    recordCheckout(harness, repo);
    let { worktree } = harness.service.getCard(ROOT).metadata;
    record(harness, ROOT, {
      worktree: {
        ...worktree,
        shared: 'copy-1',
      },
    });
    let copy = {
      id: 'copy-1',
      path: repo.own,
      repoRoot: repo.main,
      branch: BRANCH,
      claims: [
        {
          path: 'mine.html',
          cardId: ROOT,
          at: 1,
        },
      ],
      waits: [],
      runs: [],
      unassigned: [],
      parked: [],
    };
    harness.sg.commit([
      {
        op: 'set',
        path: 'workflowSharedCopies/copy-1',
        value: copy,
      },
    ], 'test');
    fs.writeFileSync(path.join(repo.own, 'other.html'), 'other\n');
    fs.writeFileSync(path.join(repo.own, 'mine.html'), 'mine\n');
    await harness.suspend(ROOT);
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    assert.match(harness.row('T-1').notification, /1 uncommitted file \("mine\.html"\)/);
    fs.rmSync(path.join(repo.own, 'mine.html'));
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
  });

  it('cancels the handoff when the task comes back before the release, and hands over again later', async () => {
    let harness = open();
    await harness.poll();
    let token = tokenOf(harness);
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w1' });
    let back = await harness.poll();
    assert.deepEqual(back.events.map(item => item.kind), ['handoff_cancelled']);
    assert.deepEqual(back.claimed, []);
    assert.equal(tokenOf(harness), token, 'the same claim');
    assert.deepEqual(pauses(harness), []);
    assert.equal(harness.runOf(ROOT).status, 'running');
    assert.match(harness.row('T-1').notification, /^Handoff cancelled/);
    let main = harness.service.orchestration.checkpoints.get('main');
    assert.equal(main.chains[ROOT].status, 'open');
    assert.equal(main.commitments.find(item => item.key === 'deliver:T-1').status, 'open');

    harness.editRow('T-1', { assignee: 'w3' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['reassignment']);
    assert.ok(pauses(harness).includes(REASSIGNED_PAUSE_REASON), 'a second handoff at the same revision pauses again');
    await harness.suspend(ROOT);
    await harness.poll();
    assert.equal(harness.row('T-1').claim, '');
    assert.match(harness.row('T-1').notification, /reassigned to w3/);
  });

  it('keeps the pause of the owner when a paused task comes back', async () => {
    let harness = open();
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w1', status: 'Paused' });
    await harness.poll();
    assert.deepEqual(pauses(harness), [TRACKER_PAUSE_REASON]);
    assert.equal(harness.runOf(ROOT).status, 'paused');
  });

  it('shows an open question again when a blocked handoff is cancelled', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.own, 'page.html'), 'draft\n');
    await harness.poll();
    recordCheckout(harness, repo);
    await harness.finish(ROOT, 'Plan: ask the owner.');
    harness.moveCard(ROOT, 'needs-decision');
    await harness.poll();
    let question = harness.row('T-1').notification;
    assert.equal(harness.row('T-1').status, 'Waiting for user');
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    assert.match(harness.row('T-1').notification, /uncommitted file/);
    harness.editRow('T-1', { assignee: 'w1' });
    await harness.poll();
    assert.equal(harness.row('T-1').notification, question);
    assert.equal(harness.row('T-1').status, 'Waiting for user');
  });

  for (let [status, resolution] of [
    ['Done', 'completed'],
    ['Cancelled', 'cancelled'],
  ]) {
    it(`closes the released card once the row ends as ${status} under the recipient`, async () => {
      let harness = open();
      await reassigned(harness);
      assert.equal(harness.row('T-1').claim, '');
      let runs = harness.service.getRunsForCard(ROOT).length;
      harness.editRow('T-1', { status: 'In progress', claim: '', notification: 'By w2' });
      await harness.poll();
      assert.equal(harness.service.getCard(ROOT).metadata.resolution, undefined, 'open while the recipient works');
      harness.editRow('T-1', { status });
      assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['handed_over']);
      let card = harness.service.getCard(ROOT);
      assert.equal(card.metadata.resolution.status, resolution);
      assert.match(JSON.stringify(harness.events(event => event.cardId === ROOT)), /Handed over to w2/);
      assert.equal(harness.service.getRunsForCard(ROOT).length, runs, 'the history stays');
      assert.equal(harness.row('T-1').notification, 'By w2', 'the row of the recipient is not written');
      assert.deepEqual((await harness.poll()).events, []);
    });
  }

  it('closes the released card when the recipient moved the finished row to the history', async () => {
    let harness = open();
    await reassigned(harness);
    harness.archiveRow('T-1', { status: 'Done' });
    await harness.poll();
    assert.equal(harness.service.getCard(ROOT).metadata.resolution.status, 'completed');
  });
});
