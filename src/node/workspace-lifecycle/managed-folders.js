import fs from 'node:fs/promises';
import path from 'node:path';

import { git } from '../git-command.js';
import { MANAGED_BUCKETS, MANAGED_DIR_NAME, resolveManagedLayout } from './layout.js';

const EXCLUDE_LINE = `/${MANAGED_DIR_NAME}/`;

// Not recursive: a missing root may be on a volume that is not connected, and a folder in its place would hide that.
async function makeFolder(dir) {
  await fs.mkdir(dir).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

/**
 * Creates the managed buckets of an existing projects root and, when that root is itself a Git repository, excludes
 * the managed folder through the repository's local exclude file. A shared `.gitignore` is never edited.
 *
 * @param {string} projectsRoot
 * @returns {Promise<{ layout: ReturnType<typeof resolveManagedLayout>, exclusion: 'local_exclude_added' | 'local_exclude_present' | 'enclosing_repository' | 'not_repository' }>}
 */
export async function prepareManagedLayout(projectsRoot) {
  let layout = resolveManagedLayout(projectsRoot);
  await makeFolder(layout.root).catch((error) => {
    throw new Error(`Projects root "${projectsRoot}" cannot be used (${error.code}). Connect its volume or check the workspace settings`);
  });
  await Promise.all(Object.values(MANAGED_BUCKETS).map(bucket => makeFolder(path.join(layout.root, bucket))));
  let exclusion = await excludeLocally(path.resolve(projectsRoot));
  return { layout, exclusion };
}

async function excludeLocally(projectsRoot) {
  let top = await git(['rev-parse', '--show-toplevel'], projectsRoot, { timeout: 5000 });
  if (!top.ok) return 'not_repository';
  let [topReal, rootReal] = await Promise.all([fs.realpath(top.stdout.trim()), fs.realpath(projectsRoot)]);
  if (topReal !== rootReal) return 'enclosing_repository';
  let gitPath = await git(['rev-parse', '--git-path', 'info/exclude'], projectsRoot, { timeout: 5000 });
  let excludePath = path.resolve(projectsRoot, gitPath.stdout.trim());
  let current = await fs.readFile(excludePath, 'utf-8').catch(() => '');
  if (current.split('\n').includes(EXCLUDE_LINE)) return 'local_exclude_present';
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  let separator = current && !current.endsWith('\n') ? '\n' : '';
  await fs.appendFile(excludePath, `${separator}${EXCLUDE_LINE}\n`);
  return 'local_exclude_added';
}
