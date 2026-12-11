import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Generated folders that must never be committed: build output, installed dependencies, the staged app runtime. */
const BUILD_OUTPUT = [
  /^dist\//,
  /(^|\/)node_modules\//,
  /^desktop\/src-tauri\/(target|gen|runtime)\//,
  /^coverage\//,
  /^tmp\//,
];

/**
 * @returns {string[] | null} tracked paths, or null outside a git checkout (an installed package)
 */
function trackedFiles() {
  try {
    return execFileSync('git', [
      'ls-files',
      '-z',
    ], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: [
        'ignore',
        'pipe',
        'ignore',
      ],
    }).split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

describe('repository hygiene', () => {
  it('tracks no build output', (t) => {
    let files = trackedFiles();
    if (!files) {
      t.skip('not a git checkout');
      return;
    }
    let tracked = files.filter((file) => BUILD_OUTPUT.some((pattern) => pattern.test(file)));
    assert.deepEqual(tracked.slice(0, 20), [], `${tracked.length} build output files are tracked; git rm -r --cached them and keep them in .gitignore`);
  });
});
