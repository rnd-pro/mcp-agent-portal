// Code navigation data: the back and forward history of code locations, and the symbols of a Project Graph
// skeleton by their full names. Skeleton entries are short aliases resolved through its legend (L); an alias the
// legend does not resolve is left out, so no alias reaches the interface.

/**
 * @typedef {{ projectId: string | null, path: string, line: number }} CodeLocation
 * @typedef {{ name: string, file: string, line: number | null, kind: 'class' | 'function' }} SkeletonSymbol
 */

const HISTORY_LIMIT = 50;

/**
 * @param {number} [limit]
 */
export function createNavigationHistory(limit = HISTORY_LIMIT) {
  /** @type {CodeLocation[]} */
  let backStack = [];
  /** @type {CodeLocation[]} */
  let forwardStack = [];
  let same = (a, b) => a && b && a.projectId === b.projectId && a.path === b.path && a.line === b.line;

  return {
    /**
     * Records the location a jump leaves; a new jump clears the forward list.
     * @param {CodeLocation | null} from
     */
    push(from) {
      if (!from?.path) return;
      if (!same(backStack.at(-1), from)) backStack.push(from);
      if (backStack.length > limit) backStack.shift();
      forwardStack = [];
    },
    /**
     * @param {CodeLocation | null} current
     * @returns {CodeLocation | null} where to go
     */
    back(current) {
      let target = backStack.pop() || null;
      if (target && current?.path) forwardStack.push(current);
      return target;
    },
    /**
     * @param {CodeLocation | null} current
     * @returns {CodeLocation | null}
     */
    forward(current) {
      let target = forwardStack.pop() || null;
      if (target && current?.path) backStack.push(current);
      return target;
    },
    canBack: () => backStack.length > 0,
    canForward: () => forwardStack.length > 0,
  };
}

/**
 * @param {any} skeleton
 * @param {unknown} entry an X entry: an alias, or { id, l } with a line
 * @returns {{ name: string | null, line: number | null }}
 */
function resolveEntry(skeleton, entry) {
  let id = typeof entry === 'object' && entry ? /** @type {any} */ (entry).id : entry;
  let legend = skeleton?.L || {};
  let name = Object.hasOwn(legend, String(id)) ? legend[String(id)] : null;
  let line = typeof entry === 'object' && entry ? Number(/** @type {any} */ (entry).l) || null : null;
  return {
    name,
    line,
  };
}

/**
 * Every exported function and class of a skeleton, by full name.
 * @param {any} skeleton
 * @returns {SkeletonSymbol[]}
 */
export function skeletonSymbols(skeleton) {
  /** @type {SkeletonSymbol[]} */
  let symbols = [];
  let seen = new Set();
  let add = (symbol) => {
    let key = `${symbol.file}\0${symbol.name}`;
    if (!symbol.name || seen.has(key)) return;
    seen.add(key);
    symbols.push(symbol);
  };
  for (let [id, node] of Object.entries(skeleton?.n || {})) {
    let { name } = resolveEntry(skeleton, id);
    if (node?.f) add({
      name,
      file: node.f,
      line: Number(node.l) || null,
      kind: 'class',
    });
  }
  for (let [file, entries] of Object.entries(skeleton?.X || {})) {
    for (let entry of entries || []) {
      let { name, line } = resolveEntry(skeleton, entry);
      add({
        name,
        file,
        line,
        kind: 'function',
      });
    }
  }
  return symbols;
}

/**
 * @param {any} skeleton
 * @param {string} file
 * @param {string} [text] the file text: declaration lines the skeleton lacks are read from it
 * @returns {SkeletonSymbol[]} the file's symbols in line order
 */
export function fileOutline(skeleton, file, text = '') {
  let lines = String(text || '').split('\n');
  return skeletonSymbols(skeleton)
    .filter((symbol) => symbol.file === file)
    .map((symbol) => ({
      ...symbol,
      line: symbol.line || declarationLine(lines, symbol.name),
    }))
    .sort((a, b) => (a.line || Infinity) - (b.line || Infinity));
}

/**
 * The first line that declares a name: a function, class, or variable declaration.
 * @param {string[]} lines
 * @param {string} name
 * @returns {number | null}
 */
export function declarationLine(lines, name) {
  let escaped = name.replace(/[$]/g, '\\$');
  let pattern = new RegExp(`(?:function\\s*\\*?\\s*|class\\s+|(?:const|let|var)\\s+)${escaped}(?![\\w$])`);
  let index = lines.findIndex((line) => pattern.test(line));
  return index >= 0 ? index + 1 : null;
}

/**
 * The changed files of a range with the skeleton symbols each one holds.
 * @param {any} skeleton
 * @param {Array<{ path: string, status?: string }>} files
 * @returns {Array<{ path: string, status: string, symbols: string[] }>}
 */
export function changedNodes(skeleton, files) {
  let byFile = new Map();
  for (let symbol of skeletonSymbols(skeleton)) {
    if (!byFile.has(symbol.file)) byFile.set(symbol.file, []);
    byFile.get(symbol.file).push(symbol.name);
  }
  return files.map((file) => ({
    path: file.path,
    status: file.status || 'modified',
    symbols: byFile.get(file.path) || [],
  }));
}

/**
 * The back and forward keys: Alt+Left and Alt+Right, and on macOS also Ctrl+- and Ctrl+Shift+- as in VS Code.
 * @param {KeyboardEvent} event
 * @returns {'back' | 'forward' | null}
 */
export function historyKey(event) {
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    if (event.key === 'ArrowLeft') return 'back';
    if (event.key === 'ArrowRight') return 'forward';
  }
  if (event.ctrlKey && !event.altKey && !event.metaKey && (event.key === '-' || event.key === '_' || event.code === 'Minus')) {
    return event.shiftKey ? 'forward' : 'back';
  }
  return null;
}
