import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { scopeRevision } from '../../../src/node/owner-controls/independent-audit.js';
import { workingContentRevision, workingRevision } from '../../../src/node/project-graph/technical-context.js';

/**
 * @param {string} directory temporary repository path
 * @returns {string} repository path
 */
export function initAuditRepository(directory) {
  fs.mkdirSync(directory, { recursive: true });
  let git = args => execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
  git(['init', '-q', '-b', 'main']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base']);
  return directory;
}

/**
 * @param {object} card card as reviewed by the fixture
 * @returns {Promise<{artifactRevision: string|null, scopeRevision: string}>}
 */
export async function auditSnapshot(card) {
  let worktree = card.metadata?.worktree;
  let artifactRevision = worktree
    ? await workingContentRevision(worktree.path, worktree.baseSha)
    : (await workingRevision(card.cwd))?.key ?? null;
  return { artifactRevision, scopeRevision: scopeRevision(card) };
}
