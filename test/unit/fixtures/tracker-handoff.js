// A tracker task with a checkout of a temporary bare repository, for the handoff tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = 'tracker-t-1';
export const BRANCH = 'feat/page';

export function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

// A checkout of a temporary bare repository on a development branch.
export function checkoutIn(dir) {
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

export function record(harness, cardId, metadata) {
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

export function recordCheckout(harness, repo, cardId = ROOT) {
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

export function commitPage(repo) {
  fs.writeFileSync(path.join(repo.own, 'page.html'), 'page\n');
  git(repo.own, 'add', 'page.html');
  git(repo.own, 'commit', '-m', 'page');
  return git(repo.own, 'rev-parse', 'HEAD');
}

export async function reassigned(harness, repo) {
  await harness.poll();
  if (repo) recordCheckout(harness, repo);
  await harness.suspend(ROOT);
  harness.editRow('T-1', { assignee: 'w2' });
  return harness.poll();
}

// A blocked task is looked at again after a minute.
export function lookAgain(harness) {
  harness.clock.value += 60_000;
  return harness.poll();
}

export function tokenOf(harness) {
  return harness.row('T-1').claim.match(/#(\S+)/)?.[1] ?? null;
}

export function pauses(harness, cardId = ROOT) {
  return harness.service.getCard(cardId).blockers;
}

export function assertNoPaths(harness) {
  assert.ok(!harness.row('T-1').notification.includes(harness.dir), harness.row('T-1').notification);
}

export function set(harness, place, value) {
  harness.sg.commit([
    {
      op: 'set',
      path: place,
      value,
    },
  ], 'test');
}

// The card worked in a project folder among the files of others.
export async function inPlace(harness, folder, metadata = {}) {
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

export async function handOver(harness) {
  harness.editRow('T-1', { assignee: 'w2' });
  return harness.poll();
}

export function assertHeld(harness, pattern) {
  assert.ok(tokenOf(harness), harness.row('T-1').notification);
  assert.match(harness.row('T-1').notification, pattern);
  assertNoPaths(harness);
}

export function assertReleased(harness, pattern = /^Released by/) {
  assert.equal(harness.row('T-1').claim, '', harness.row('T-1').notification);
  assert.match(harness.row('T-1').notification, pattern);
  assertNoPaths(harness);
}
