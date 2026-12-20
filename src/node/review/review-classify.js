import { git } from '../git-command.js';

// Generated files, dependencies and build artifacts of a review range (owner decision D13): they stay in the
// review set, its attribution and its coverage, but the file list collapses them into one group with counts.
// Submodule pointers are never hidden.

export const HIDDEN_CATEGORIES = [
  'generated',
  'dependency',
  'build',
];

const DEPENDENCY_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'Gemfile.lock',
  'poetry.lock',
  'Pipfile.lock',
  'composer.lock',
  'go.sum',
]);
const DEPENDENCY_FOLDERS = /(^|\/)(node_modules|vendor|bower_components)\//;
const BUILD_FOLDERS = /(^|\/)(dist|build|out|coverage)\//;
const BUILD_FILES = /\.(min\.js|min\.css|map)$/;

/**
 * The category of a path by name alone, or null for a reviewable file.
 * @param {string} filePath
 * @param {{ patterns?: Record<string, string[]> }} [options] per-project patterns: category -> path prefixes or suffixes
 * @returns {string|null}
 */
export function classifyPath(filePath, options = {}) {
  let name = filePath.slice(filePath.lastIndexOf('/') + 1);
  for (let [category, patterns] of Object.entries(options.patterns || {})) {
    if (!HIDDEN_CATEGORIES.includes(category)) continue;
    if (patterns.some((pattern) => filePath.startsWith(pattern) || filePath.endsWith(pattern))) return category;
  }
  if (DEPENDENCY_FILES.has(name) || DEPENDENCY_FOLDERS.test(filePath)) return 'dependency';
  if (BUILD_FOLDERS.test(filePath) || BUILD_FILES.test(name)) return 'build';
  return null;
}

/**
 * Paths that .gitattributes marks generated (`linguist-generated` or `generated`).
 * @param {string} dir
 * @param {string[]} paths
 * @returns {Promise<Set<string>>}
 */
export async function readGeneratedPaths(dir, paths) {
  let generated = new Set();
  if (!paths.length) return generated;
  let result = await git([
    'check-attr',
    '-z',
    'linguist-generated',
    'generated',
    '--',
    ...paths,
  ], dir, { timeout: 10_000 });
  if (!result.ok) return generated;
  let tokens = result.stdout.split('\0');
  for (let index = 0; index + 2 < tokens.length; index += 3) {
    let [filePath, , value] = tokens.slice(index, index + 3);
    if (value === 'set' || value === 'true') generated.add(filePath);
  }
  return generated;
}

/**
 * @param {Array<{ path: string, submodule?: boolean }>} files
 * @param {Set<string>} generated
 * @param {{ patterns?: Record<string, string[]> }} [options]
 * @returns {Map<string, string>} path -> hidden category
 */
export function hiddenCategories(files, generated, options = {}) {
  let hidden = new Map();
  for (let file of files) {
    if (file.submodule) continue;
    let category = generated.has(file.path) ? 'generated' : classifyPath(file.path, options);
    if (category) hidden.set(file.path, category);
  }
  return hidden;
}

/**
 * @param {Iterable<string>} categories
 * @returns {{ total: number, generated: number, dependency: number, build: number }}
 */
export function countHidden(categories) {
  let counts = {
    total: 0,
    generated: 0,
    dependency: 0,
    build: 0,
  };
  for (let category of categories) {
    counts.total += 1;
    counts[category] += 1;
  }
  return counts;
}
