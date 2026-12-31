// A handoff against remotes that changed since the last fetch, and leftovers whose owner is not the task.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  assertHeld, assertReleased, BRANCH, checkoutIn, commitPage, git, handOver, inPlace, lookAgain, reassigned, record, recordCheckout,
  ROOT, set,
} from './fixtures/tracker-handoff.js';
import { createTrackerHarness } from './fixtures/tracker-main-board.js';

let harnesses = [];

afterEach(async () => {
  let opened = harnesses;
  harnesses = [];
  for (let harness of opened) await harness.close();
  for (let harness of opened) harness.remove();
});

function open(rows = ['T-1']) {
  let harness = createTrackerHarness({
    rows: rows.map(id => ({
      id,
      title: `Write ${id}`,
      description: 'One page.',
    })),
    stageField: 'stage',
  });
  harnesses.push(harness);
  return harness;
}

let alertsOf = (harness, reason) => harness.alerts.filter(alert => alert.reason === reason);
let refsOf = dir => git(dir, 'for-each-ref');

// The clone of another person, who changes the remote without a fetch here.
function otherClone(harness, repo) {
  let dir = path.join(harness.dir, 'other');
  git(harness.dir, 'clone', repo.remote, dir);
  return dir;
}

function commitIn(dir, file) {
  fs.writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, 'add', file);
  git(dir, 'commit', '-m', file);
}

describe('a handoff against a remote that went on', () => {
  it('does not call a commit pushed after a force push dropped it', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    commitPage(repo);
    git(repo.own, 'push', 'origin', BRANCH);
    let other = otherClone(harness, repo);
    commitIn(other, 'else.html');
    git(other, 'push', '--force', 'origin', `HEAD:${BRANCH}`);
    let refs = refsOf(repo.main);
    await reassigned(harness, repo);
    assertHeld(harness, /no branch of the remote holds commit/);
    assert.equal(refsOf(repo.main), refs, 'no branch moved');
    assert.equal(fs.existsSync(path.join(repo.main, '.git', 'FETCH_HEAD')), false);
  });

  it('finds work that was merged on the remote and not fetched here', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let sha = commitPage(repo);
    git(repo.own, 'push', 'origin', BRANCH);
    let other = otherClone(harness, repo);
    git(other, 'merge', '--no-ff', '-m', 'merge', `origin/${BRANCH}`);
    git(other, 'push', 'origin', 'main', `:${BRANCH}`);
    let refs = refsOf(repo.main);
    await reassigned(harness, repo);
    assertReleased(harness, new RegExp(`branch "main", commit ${sha.slice(0, 12)}, pushed`));
    assert.equal(refsOf(repo.main), refs, 'no branch moved');
  });

  it('asks a silent remote once for all tasks, and an answering one before every release', async () => {
    let harness = open(['T-1', 'T-2']);
    let repo = checkoutIn(harness.dir);
    commitPage(repo);
    git(repo.own, 'push', 'origin', BRANCH);
    let log = path.join(harness.dir, 'asked');
    let off = path.join(harness.dir, 'off');
    let ssh = path.join(harness.dir, 'ssh.sh');
    fs.writeFileSync(off, '');
    fs.writeFileSync(ssh, `#!/bin/sh\necho asked >> '${log}'\n[ -f '${off}' ] && exit 1\nfor last; do :; done\neval "$last"\n`, { mode: 0o755 });
    git(repo.main, 'config', 'core.sshCommand', ssh);
    git(repo.main, 'config', 'ssh.variant', 'simple');
    git(repo.main, 'remote', 'set-url', 'origin', `ssh://host${repo.remote}`);
    let asked = () => fs.readFileSync(log, 'utf8').trim().split('\n').length;
    await harness.poll();
    recordCheckout(harness, repo);
    recordCheckout(harness, repo, 'tracker-t-2');
    // The second task still waits for its turn.
    await harness.suspend(ROOT);
    harness.editRow('T-1', { assignee: 'w2' });
    harness.editRow('T-2', { assignee: 'w2' });
    await harness.poll();
    assert.match(harness.row('T-1').notification, /the remote gave no answer/);
    assert.match(harness.row('T-2').notification, /the remote gave no answer/);
    assert.equal(asked(), 1);
    fs.rmSync(off);
    await lookAgain(harness);
    assert.deepEqual([harness.row('T-1').claim, harness.row('T-2').claim], ['', '']);
    assert.equal(asked(), 3);
  });
});

describe('files whose owner is not the task', () => {
  it('hands a report in an artifact folder over with a count, also when one is missing', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let reports = path.join(harness.dir, 'artifacts');
    fs.mkdirSync(reports);
    fs.writeFileSync(path.join(reports, 'report.md'), 'report\n');
    await inPlace(harness, repo.main, { files: ['report.md', 'gone.md'].map(name => path.join(reports, name)) });
    await handOver(harness);
    assertReleased(harness, /Result files that stay on the source: 2 \(missing or not readable: 1\)\./);
    assert.equal(fs.readFileSync(path.join(reports, 'report.md'), 'utf8'), 'report\n');
    assert.deepEqual(harness.alerts.filter(alert => alert.reason.startsWith('handoff_')), []);
  });

  it('counts a report of a card with a copy of its own', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let report = path.join(harness.dir, 'report.md');
    fs.writeFileSync(report, 'report\n');
    fs.writeFileSync(path.join(repo.main, 'index.html'), 'of a person\n');
    await harness.poll();
    recordCheckout(harness, repo);
    record(harness, ROOT, { files: [report, 'index.html', path.join(repo.main, 'index.html')] });
    await harness.suspend(ROOT);
    await handOver(harness);
    assertReleased(harness, /Result files that stay on the source: 1\./);
  });

  it('checks a declared file in another checkout, and nothing else there', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let other = otherClone(harness, repo);
    fs.writeFileSync(path.join(other, 'mine.html'), 'mine\n');
    fs.writeFileSync(path.join(other, 'foreign.html'), 'foreign\n');
    await inPlace(harness, repo.main, { files: [path.join(other, 'mine.html')] });
    await handOver(harness);
    assertHeld(harness, /site, branch "main": 1 uncommitted file \("mine\.html"\)/);
    commitIn(other, 'mine.html');
    await lookAgain(harness);
    assertHeld(harness, /1 commit on no remote/);
    git(other, 'push', 'origin', 'main');
    await lookAgain(harness);
    assertReleased(harness);
  });

  it('blocks when the other checkout of a declared file cannot be read', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let other = otherClone(harness, repo);
    fs.writeFileSync(path.join(other, '.git', 'HEAD'), 'broken\n');
    await inPlace(harness, repo.main, { files: [path.join(other, 'index.html')] });
    await handOver(harness);
    assertHeld(harness, /the checkout with the declared file "index\.html" cannot be read/);
  });

  it('matches a file named from the repository when the run worked in a folder of it', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let folder = path.join(repo.main, 'pkg');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'a.js'), 'a\n');
    await inPlace(harness, folder, { files: ['pkg/a.js'] });
    await handOver(harness);
    assertHeld(harness, /1 uncommitted file \("pkg\/a\.js"\)/);
  });

  for (let isCopy of [false, true]) {
    it(`follows a file committed by hand in a ${isCopy ? 'shared copy' : 'project folder'} until it is pushed`, async () => {
      let harness = open();
      let repo = checkoutIn(harness.dir);
      let dir = isCopy ? repo.own : repo.main;
      let branch = isCopy ? BRANCH : 'main';
      if (isCopy) {
        await harness.poll();
        recordCheckout(harness, repo);
        let { worktree } = harness.service.getCard(ROOT).metadata;
        record(harness, ROOT, {
          worktree: {
            ...worktree,
            shared: 'copy-1',
          },
          files: ['mine.html'],
        });
        set(harness, 'workflowSharedCopies/copy-1', {
          id: 'copy-1',
          path: dir,
          repoRoot: repo.main,
          branch,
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
        });
        await harness.suspend(ROOT);
      } else await inPlace(harness, dir, { files: ['mine.html'] });
      fs.writeFileSync(path.join(dir, 'mine.html'), 'mine\n');
      await handOver(harness);
      assertHeld(harness, /1 uncommitted file \("mine\.html"\)/);
      commitIn(dir, 'mine.html');
      let sha = git(dir, 'rev-parse', 'HEAD');
      commitIn(dir, 'foreign.html');
      // A clean file loses its claim when another card asks for it.
      if (isCopy) {
        set(harness, 'workflowSharedCopies/copy-1', {
          ...harness.sg.get('workflowSharedCopies/copy-1'),
          claims: [],
        });
      }
      await lookAgain(harness);
      assertHeld(harness, /: 1 file \("mine\.html"\) in commits on no remote/);
      git(dir, 'push', 'origin', `HEAD:${branch}`);
      await lookAgain(harness);
      assertReleased(harness, new RegExp(`branch "${branch}", newest pushed commit that changes its files: ${sha.slice(0, 12)}\\.`));
    });
  }

  it('does not block on an unpushed commit of others, and asks the remote about the own one', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    commitIn(repo.main, 'mine.html');
    git(repo.main, 'push', 'origin', 'main');
    commitIn(repo.main, 'foreign.html');
    await inPlace(harness, repo.main, { files: ['mine.html'] });
    git(repo.remote, 'update-ref', 'refs/heads/main', repo.base);
    await handOver(harness);
    assertHeld(harness, /no branch of the remote holds commit/);
    git(repo.main, 'push', 'origin', 'HEAD~1:main');
    await lookAgain(harness);
    assertReleased(harness);
  });

  it('notes changes in repositories directly below a run folder without one', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.main, 'other.js'), 'other\n');
    await inPlace(harness, harness.dir);
    await handOver(harness);
    assertReleased(harness, /not known whether it belongs to this task: repositories in a run folder, no branch: 1 uncommitted file\./);
    assert.equal(alertsOf(harness, 'handoff_unattributed').length, 1);
  });

  it('notes a dead worktree link below a run folder and releases the task', async () => {
    let harness = open();
    let folder = path.join(harness.dir, 'runs');
    fs.mkdirSync(path.join(folder, 'dead'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'dead', '.git'), `gitdir: ${path.join(harness.dir, 'gone')}\n`);
    await inPlace(harness, folder);
    await handOver(harness);
    assertReleased(harness, /not known whether it belongs to this task: repositories in a run folder, no branch: 1 not readable\./);
    assert.equal(alertsOf(harness, 'handoff_unattributed').length, 1);
  });

  it('checks a relative declared path that leads out of the copy of the card', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    let other = otherClone(harness, repo);
    fs.writeFileSync(path.join(other, 'mine.html'), 'mine\n');
    await harness.poll();
    recordCheckout(harness, repo);
    record(harness, ROOT, { files: ['../../other/mine.html'] });
    await harness.suspend(ROOT);
    await handOver(harness);
    assertHeld(harness, /1 uncommitted file \("mine\.html"\)/);
  });

  it('counts undeclared files and stashes of a shared folder in the note', async () => {
    let harness = open();
    let repo = checkoutIn(harness.dir);
    fs.writeFileSync(path.join(repo.main, 'index.html'), 'stashed\n');
    git(repo.main, 'stash', 'push');
    fs.writeFileSync(path.join(repo.main, 'other.js'), 'other\n');
    await inPlace(harness, repo.main, { files: ['index.html'] });
    await handOver(harness);
    assertReleased(harness, /not known whether it belongs to this task: site, branch "main": 1 uncommitted file, 1 stash\./);
    assert.equal(alertsOf(harness, 'handoff_unattributed').length, 1);
  });

  it('shows no text of a hook or a remote on the shared row', async () => {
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
      sha,
      submodules: [],
      state: 'stopped',
      code: 'push_refused',
      reason: 'the push failed: visit the page of Mallory',
      attempts: 1,
      at: harness.clock.value,
    });
    await harness.suspend(ROOT);
    await handOver(harness);
    assertHeld(harness, /could not push it: the remote refused it\)/);
    assert.doesNotMatch(harness.row('T-1').notification, /Mallory/);
  });

  it('advises no push when the folder of a run is gone and nothing was recorded', async () => {
    let harness = open();
    let folder = path.join(harness.dir, 'gone');
    await inPlace(harness, folder);
    await handOver(harness);
    assertHeld(harness, /folder of a run is missing.*A person must end the task or assign it back/);
    assert.doesNotMatch(harness.row('T-1').notification, /WIP/);
  });

  for (let [isDropped, column] of [
    [true, 'rejected'],
    [false, 'done'],
  ]) {
    it(`${isDropped ? 'only counts' : 'blocks'} uncommitted files of a ${column} child`, async () => {
      let harness = open();
      let repo = checkoutIn(harness.dir);
      await harness.poll();
      set(harness, 'workflowCards/kid', {
        ...harness.service.getCard(ROOT),
        id: 'kid',
        title: 'Child',
        parentCardId: ROOT,
      });
      recordCheckout(harness, repo, 'kid');
      harness.moveCard('kid', column);
      fs.writeFileSync(path.join(repo.own, 'page.html'), 'draft\n');
      await harness.suspend(ROOT);
      await handOver(harness);
      if (isDropped) assertReleased(harness, /branch "feat\/page": 1 uncommitted file/);
      else assertHeld(harness, /1 uncommitted file \("page\.html"\)/);
    });
  }
});
