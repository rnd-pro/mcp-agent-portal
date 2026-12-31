// What a handoff must not overlook: work that is hard to see, answers that are old, and an end that comes in between.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  assertNoPaths, BRANCH, checkoutIn, commitPage, git, lookAgain, reassigned, record, recordCheckout, ROOT, tokenOf,
} from './fixtures/tracker-handoff.js';
import { trackerBudget } from './fixtures/tracker-host.js';
import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';

const MINUTE = 60_000;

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

function set(harness, place, value) {
  harness.sg.commit([
    {
      op: 'set',
      path: place,
      value,
    },
  ], 'test');
}

let noteOf = harness => harness.row('T-1').notification;
let alertsOf = (harness, reason) => harness.alerts.filter(alert => alert.reason === reason);

// The card worked in a project folder among the files of others.
async function inPlace(harness, folder, metadata = {}) {
  await harness.poll();
  await harness.suspend(ROOT);
  let run = harness.runOf(ROOT);
  set(harness, `workflowRuns/${run.id}`, {
    ...run,
    routing: {
      stage: 'execute',
    },
    roleRouting: {
      stage: 'execute',
    },
    workingDir: folder,
  });
  record(harness, ROOT, metadata);
}

async function handOver(harness) {
  harness.editRow('T-1', { assignee: 'w2' });
  return harness.poll();
}

function assertHeld(harness, pattern) {
  assert.ok(tokenOf(harness), noteOf(harness));
  assert.match(noteOf(harness), pattern);
  assertNoPaths(harness);
}

function assertReleased(harness, pattern = /^Released by/) {
  assert.equal(harness.row('T-1').claim, '', noteOf(harness));
  assert.match(noteOf(harness), pattern);
  assertNoPaths(harness);
}

describe('work a handoff must not overlook', () => {
  it('keeps the claim when a shared folder cannot be read', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    await inPlace(harness, repo.main);
    fs.writeFileSync(path.join(repo.main, '.git', 'HEAD'), 'broken\n');
    await handOver(harness);
    assertHeld(harness, /cannot be read/);
  });

  it('releases work in a folder that is proven to have no repository', async () => {
    let harness = open();
    let folder = path.join(harness.dir, 'notes');
    fs.mkdirSync(folder);
    await inPlace(harness, folder);
    await handOver(harness);
    assertReleased(harness, /no code changes recorded/);
  });

  it('finds a commit on the recorded branch after a switch to another one', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    commitPage(repo);
    git(repo.own, 'switch', '-c', 'other', repo.base);
    await reassigned(harness, repo);
    assertHeld(harness, /1 commit on no remote/);
  });

  it('finds what was stashed on the recorded branch only', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.main, 'index.html'), 'of another worktree\n');
    git(repo.main, 'stash', 'push');
    fs.writeFileSync(path.join(repo.own, 'index.html'), 'mine\n');
    git(repo.own, 'stash', 'push');
    await reassigned(harness, repo);
    assertHeld(harness, /1 stashed change[^s]/);
    git(repo.own, 'stash', 'drop');
    await lookAgain(harness);
    assertReleased(harness);
    assert.equal(git(repo.main, 'stash', 'list').split('\n').length, 1);
  });

  for (let [name, declared] of [
    ['a folder', () => 'src/'],
    ['a pattern', () => 'src/*.js'],
    ['a dotted path', () => './src/a.js'],
    ['an absolute path', folder => path.join(folder, 'src/a.js')],
  ]) {
    it(`matches declared files written as ${name}`, async () => {
      let harness = open();
      let repo = checkoutIn(harness.dir);
      await inPlace(harness, repo.main, { files: [declared(repo.main)] });
      fs.mkdirSync(path.join(repo.main, 'src'));
      fs.writeFileSync(path.join(repo.main, 'src/a.js'), 'mine\n');
      fs.writeFileSync(path.join(repo.main, 'other.js'), 'other\n');
      await handOver(harness);
      assertHeld(harness, /1 uncommitted file \("src\/a\.js"\)/);
    });
  }

  it('releases with a count and one alert when the owner of changed files is not known', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    await inPlace(harness, repo.main);
    fs.writeFileSync(path.join(repo.main, 'a.js'), 'a\n');
    fs.writeFileSync(path.join(repo.main, 'b.js'), 'b\n');
    await handOver(harness);
    assertReleased(harness, /not known whether they belong to this task: site, branch "main": 2 uncommitted files/);
    await harness.poll();
    assert.equal(alertsOf(harness, 'handoff_unattributed').length, 1);
  });

  it('checks recorded commits after the copy of the card was cleaned up', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let sha = commitPage(repo);
    git(repo.main, 'worktree', 'remove', repo.own);
    await inPlace(harness, repo.own, {
      publication: {
        branch: BRANCH,
        commits: [
          {
            sha,
          },
        ],
      },
    });
    set(harness, `workflowCards/${ROOT}`, {
      ...harness.service.getCard(ROOT),
      cwd: repo.main,
    });
    await handOver(harness);
    assertHeld(harness, /1 commit on no remote/);
    git(repo.main, 'push', 'origin', BRANCH);
    await lookAgain(harness);
    assertReleased(harness, new RegExp(`branch "${BRANCH}", commit ${sha.slice(0, 12)}, pushed`));
  });

  it('keeps the claim when a recorded commit cannot be found', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    await inPlace(harness, repo.main, {
      publication: {
        branch: BRANCH,
        commits: [
          {
            sha: 'a'.repeat(40),
          },
        ],
      },
    });
    await handOver(harness);
    assertHeld(harness, /a recorded commit cannot be found/);
  });

  it('asks the remote before it calls a commit pushed', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let sha = commitPage(repo);
    git(repo.own, 'push', 'origin', BRANCH);
    git(repo.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`);
    await reassigned(harness, repo);
    assertHeld(harness, /no branch of the remote holds commit/);
    let away = `${repo.remote}-away`;
    fs.renameSync(repo.remote, away);
    await lookAgain(harness);
    assertHeld(harness, /remote cannot be reached/);
    fs.renameSync(away, repo.remote);
    git(repo.remote, 'fetch', repo.main, `${BRANCH}:refs/heads/saved`);
    git(repo.main, 'fetch', 'origin');
    await lookAgain(harness);
    assertReleased(harness, new RegExp(`branch "saved", commit ${sha.slice(0, 12)}, pushed`));
  });

  it('names the branch of the remote for work in a shared copy', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    git(repo.own, 'branch', '-m', 'agent-portal-shared');
    let sha = commitPage(repo);
    git(repo.own, 'push', 'origin', 'agent-portal-shared:agent-portal-shared-1a2b3c4d');
    await harness.poll();
    recordCheckout(harness, repo);
    let { worktree } = harness.service.getCard(ROOT).metadata;
    record(harness, ROOT, {
      worktree: {
        ...worktree,
        branch: 'agent-portal-shared',
        shared: 'copy-1',
      },
      publication: {
        branch: 'agent-portal-shared',
        commits: [
          {
            sha,
          },
        ],
      },
    });
    await harness.suspend(ROOT);
    await handOver(harness);
    assertReleased(harness, /branch "agent-portal-shared-1a2b3c4d", commit \w{12}, pushed/);
  });

  it('counts a squash-merged card as saved by its release record', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    commitPage(repo);
    git(repo.main, 'merge', '--squash', BRANCH);
    git(repo.main, 'commit', '-m', 'page (squashed)');
    await harness.poll();
    recordCheckout(harness, repo);
    let child = {
      ...harness.service.getCard(ROOT),
      id: 'kid',
      title: 'Child',
      parentCardId: ROOT,
    };
    set(harness, 'workflowCards/kid', child);
    record(harness, ROOT, { worktree: undefined });
    record(harness, 'kid', {
      releaseRecord: {
        reconciled: true,
        targetBranch: 'main',
        commits: [git(repo.main, 'rev-parse', 'HEAD')],
      },
    });
    harness.moveCard('kid', 'done');
    await harness.suspend(ROOT);
    await handOver(harness);
    assertHeld(harness, /1 commit on no remote/);
    git(repo.main, 'push', 'origin', 'main');
    await lookAgain(harness);
    assertReleased(harness, /branch "main", commit \w{12}, pushed/);
  });

  it('names no local folder without an origin', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    commitPage(repo);
    git(repo.main, 'remote', 'remove', 'origin');
    await reassigned(harness, repo);
    assertHeld(harness, /a repository without a remote named origin, branch "feat\/page"/);
    assert.doesNotMatch(noteOf(harness), /\bsite\b/);
  });

  it('shows no path, token or odd check result on the shared row', async () => {
    let harness = open();
    await harness.poll();
    let token = `ghp_${'a1B2'.repeat(9)}`;
    set(harness, `workflowCards/${ROOT}`, {
      ...harness.service.getCard(ROOT),
      title: `Fix /Users/someone/secret/file.js\nwith ${token} ${'long '.repeat(900)}`,
    });
    set(harness, `workflowChecks/${ROOT}`, {
      cardId: ROOT,
      checks: {
        [`lint /Users/someone/x ${token}`]: 'passed',
        unit: 'see /Users/someone/log',
      },
    });
    await harness.suspend(ROOT);
    await handOver(harness);
    let note = noteOf(harness);
    assert.doesNotMatch(note, /someone|ghp_|\n/);
    assert.match(note, /unit other/);
    assert.ok(note.length < 2200, String(note.length));
  });
});

describe('a handoff that does not go on', () => {
  it('asks for a person after 15 minutes without a stop, and never releases for the time', async () => {
    let harness = open();
    await harness.poll();
    await handOver(harness);
    assert.equal(alertsOf(harness, 'handoff_blocked').length, 0);
    for (let minutes of [16, 60]) {
      await harness.poll(minutes * MINUTE);
      assertHeld(harness, /the running work has not stopped: "Write the page".*w1@inst-1 must/);
    }
    assert.equal(alertsOf(harness, 'handoff_blocked').length, 1);
  });

  for (let [status, resolution] of [
    ['Cancelled', 'cancelled'],
    ['Done', 'completed'],
  ]) {
    it(`ends the task when the row becomes ${status} while the handoff is blocked`, async () => {
      let harness = open();
      let repo = checkoutIn(harness.dir);
      fs.writeFileSync(path.join(repo.own, 'page.html'), 'draft\n');
      await reassigned(harness, repo);
      assertHeld(harness, /uncommitted file/);
      harness.editRow('T-1', { status });
      await harness.poll();
      assert.equal(harness.row('T-1').claim, '');
      assert.equal(harness.row('T-1').status, status);
      assert.equal(harness.service.getCard(ROOT).metadata.resolution.status, resolution);
      assert.deepEqual((await harness.poll()).events, []);
    });
  }

  it('raises the alert again for a second blocked handoff', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.own, 'page.html'), 'draft\n');
    await reassigned(harness, repo);
    harness.editRow('T-1', { assignee: 'w1' });
    await harness.poll();
    await harness.suspend(ROOT);
    await handOver(harness);
    assert.equal(alertsOf(harness, 'handoff_blocked').length, 2);
  });

  it('delivers the end under the recipient once, also when the card stays open', async () => {
    let harness = open();
    await reassigned(harness);
    let retire = harness.service.retireWorkItem;
    harness.service.retireWorkItem = async () => ({ ok: true });
    harness.editRow('T-1', { status: 'Done' });
    let first = await harness.poll();
    let second = await harness.poll();
    harness.service.retireWorkItem = retire;
    assert.deepEqual([first.events.length, second.events.length], [1, 0]);
  });

  it('does not repeat the look at every poll while it is blocked', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.own, 'page.html'), 'draft\n');
    await reassigned(harness, repo);
    fs.rmSync(path.join(repo.own, 'page.html'));
    await harness.poll();
    assertHeld(harness, /uncommitted file/);
    await lookAgain(harness);
    assertReleased(harness);
  });

  it('tries the push of recorded commits once more, also over a restart, and shows a final refusal', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let sha = commitPage(repo);
    await harness.poll();
    recordCheckout(harness, repo);
    record(harness, ROOT, {
      publication: {
        branch: BRANCH,
        commits: [
          {
            sha,
          },
        ],
      },
    });
    set(harness, `workflowBranchPushes/${ROOT}`, {
      cardId: ROOT,
      projectId: null,
      sha,
      branch: BRANCH,
      baseRef: 'main',
      path: repo.own,
      repoRoot: repo.main,
      isShared: false,
      submodules: [],
      state: 'stopped',
      code: 'no_answer',
      reason: 'the remote gave no answer',
      attempts: 4,
      nextAt: 0,
      at: harness.clock.value,
    });
    await harness.suspend(ROOT);
    let retried = [];
    let retry = harness.service.retryPush;
    harness.service.retryPush = cardId => retried.push(cardId) && retry(cardId);
    await handOver(harness);
    assertHeld(harness, /could not push it: the remote gave no answer/);
    for (let tries = 0; harness.sg.get(`workflowBranchPushes/${ROOT}`).state === 'due' && tries < 100; tries += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await lookAgain(harness);
    assertHeld(harness, /could not push it: \S.*is not/);
    await harness.close();
    let again = open({ dir: harness.dir });
    again.service.retryPush = cardId => retried.push(cardId);
    await lookAgain(again);
    assertHeld(again, /could not push it/);
    assert.deepEqual(retried, [ROOT]);
  });

  it('keeps a second queue on the same rows out until the work is saved', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.own, 'page.html'), 'draft\n');
    let started = [];
    let at = 100_000;
    let second = createTrackerQueue({
      readBudget: trackerBudget,
      source: harness.source,
      dispatcher: {
        async start(task) {
          started.push(task.taskId);
          return {
            sessionId: 'second',
          };
        },
        async status() {
          return {
            state: 'running',
          };
        },
      },
      workerId: 'w2',
      installationId: 'inst-2',
      stateDir: path.join(harness.dir, 'second-queue'),
      fields: {
        notification: 'notification',
        output: 'output',
        stage: 'stage',
      },
      claimedPatch: {
        status: 'In progress',
      },
      now: () => at++,
    });
    await reassigned(harness, repo);
    harness.editRow('T-1', { status: 'New' });
    await second.poll();
    assert.deepEqual(started, []);
    assertHeld(harness, /uncommitted file/);
    fs.rmSync(path.join(repo.own, 'page.html'));
    await lookAgain(harness);
    assertReleased(harness);
    await second.poll();
    assert.deepEqual(started, ['T-1']);
    await harness.poll();
    assert.match(harness.row('T-1').claim, /^w2@inst-2/);
  });
});
