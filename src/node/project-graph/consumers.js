// Real consumers of a symbol in a checkout: every tracked or untracked (not ignored) line that names it as
// a word, tests, .mjs files and method calls included. Project Graph's `usages` sees direct calls from
// classes in source files only and `deadcode` ignores tests and .mjs, so their findings are leads that
// this check confirms or rejects.
import { git } from '../git-command.js';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/**
 * @param {string} file
 * @param {string} text
 * @param {string} name
 * @returns {'test'|'mjs'|'method'|'source'}
 */
function consumerKind(file, text, name) {
  if (TEST_FILE.test(file)) return 'test';
  if (file.endsWith('.mjs')) return 'mjs';
  if (text.includes(`.${name}(`) || text.includes(`.${name} (`)) return 'method';
  return 'source';
}

function definesName(text, name) {
  return new RegExp(`\\b(?:function\\*?|class|const|let|var)\\s+${name.replaceAll('$', '\\$')}\\b`).test(text);
}

/**
 * The lines that use `name`, without its definitions; consumers in other files first.
 *
 * @param {string} checkout
 * @param {string} name
 * @param {object} [options]
 * @param {string|null} [options.file] the definition's file, relative to the checkout
 * @param {number|null} [options.line] the definition's line
 * @param {number} [options.limit] consumer lines kept in the result
 * @returns {Promise<{name: string, command: string, count: number, external: number, kinds: Record<string, number>, consumers: string[]}|null>}
 *   `external`: consumers outside the definition's file; null for a name git grep cannot search as a word
 */
export async function findConsumers(checkout, name, { file = null, line = null, limit = 6 } = {}) {
  if (!IDENTIFIER.test(String(name || ''))) return null;
  let command = `git grep -n -w -I -F --untracked -- ${name}`;
  let result = await git(['grep', '-n', '-w', '-I', '-F', '--untracked', '--', name], checkout, { timeout: 15_000 });
  let kinds = {
    test: 0,
    mjs: 0,
    method: 0,
    source: 0,
  };
  let consumers = [];
  let local = [];
  for (let entry of result.ok ? result.stdout.split('\n') : []) {
    let match = /^(.*?):(\d+):(.*)$/.exec(entry);
    if (!match) continue;
    let [, path, lineText, text] = match;
    if ((path === file && Number(lineText) === line) || definesName(text, name)) continue;
    let kind = consumerKind(path, text, name);
    kinds[kind] += 1;
    (path === file ? local : consumers).push(`${path}:${lineText} (${kind})`);
  }
  let external = consumers.length;
  consumers.push(...local);
  return {
    name,
    command,
    count: consumers.length,
    external,
    kinds,
    consumers: consumers.slice(0, limit),
  };
}
