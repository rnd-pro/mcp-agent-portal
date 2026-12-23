/**
 * mock-sources.js - Repository files of the demo project, read from the demo build itself.
 */
import { projectHistory } from './mock-data.js';

// demo/build.js copies the files of the demo project tree and writes their paths here.
const sourceFiles = new Set([/* __SOURCE_FILES__ */]);
const root = new URL('../', import.meta.url);

/**
 * @param {string} requested absolute demo path or a path relative to the project
 */
export function sourcePath(requested) {
  let project = projectHistory.projects.find(({ path }) => requested === path || requested.startsWith(`${path}/`));
  return (project ? requested.slice(project.path.length) : requested).replace(/^\.?\//, '');
}

/**
 * @param {string} path relative to the project
 * @returns {Promise<string | null>} null when the demo has no such file
 */
export async function readSource(path) {
  if (!sourceFiles.has(path)) return null;
  let response = await fetch(new URL(path, root));
  return response.ok ? response.text() : null;
}

/**
 * The context notes stored beside a source file (`name.ctx`, `name.ctx.md`), or the project notes of a folder.
 * @param {string} path relative to the project
 * @returns {Promise<string | null>}
 */
export async function readSourceDocs(path) {
  let base = path.replace(/\.ctx(\.md)?$/, '').replace(/\.[a-zA-Z0-9]+$/, '');
  let candidates = path.includes('.')
    ? [
      `${base}.ctx`,
      `${base}.ctx.md`,
    ]
    : [
      `${path}/project.ctx`,
    ];
  let notes = (await Promise.all(candidates.map(readSource))).filter(Boolean);
  return notes.length ? notes.join('\n\n---\n\n') : null;
}
