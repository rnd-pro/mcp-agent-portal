// The part of a Project Graph skeleton that concerns a set of focus files: their classes, functions,
// web components and imports. Shared by the graph session (which picks the symbols to follow with usages,
// deps and expand) and the context package Agent Pool renders (`focus_graph`).
import path from 'node:path';

export const FOCUS_GRAPH_SYMBOL_LIMIT = 8;

const SOURCE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.py',
  '.go',
]);

/**
 * @param {string} file
 * @returns {boolean} whether Project Graph parses the file
 */
export function isSourceFile(file) {
  return SOURCE_EXTENSIONS.has(path.extname(String(file || '')).toLowerCase());
}

/**
 * A scope entry relative to the checkout, without glob parts: `src/a/*.js` -> `src/a`.
 *
 * @param {string} root
 * @param {string} entry
 * @returns {string|null} null for an entry outside the checkout
 */
export function scopePath(root, entry) {
  let value = String(entry || '').trim();
  if (!value) return null;
  let relative = path.isAbsolute(value) ? path.relative(root, value) : path.normalize(value);
  let parts = relative.split(path.sep);
  let wildcard = parts.findIndex(part => /[*?[{]/.test(part));
  if (wildcard >= 0) parts = parts.slice(0, wildcard);
  relative = parts.join('/');
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return relative.replace(/\/+$/, '') || '.';
}

/**
 * The files of a scope inside one scanned directory, relative to that directory. An entry naming the
 * directory itself (or a parent) puts every file of it in focus: ''.
 *
 * @param {string} dir scanned directory, relative to the checkout
 * @param {string[]} entries scope entries, relative to the checkout
 * @returns {string[]}
 */
export function focusFilesIn(dir, entries) {
  let files = [];
  for (let entry of entries) {
    if (entry === dir || entry === '.' || dir.startsWith(`${entry}/`)) {
      files.push('');
      continue;
    }
    let relative = dir === '.' ? entry : path.posix.relative(dir, entry);
    if (!relative.startsWith('..')) files.push(relative);
  }
  return [...new Set(files)];
}

function inFocus(focus, file) {
  if (!file) return false;
  return focus.has(file) || focus.has('') || [...focus].some(entry => entry && file.startsWith(`${entry}/`));
}

/**
 * @param {object} skeleton
 * @param {string[]} files focus files relative to the skeleton's directory ('' for all)
 * @param {number} [limit]
 * @returns {object[]}
 */
export function collectFocusSymbols(skeleton = {}, files = [], limit = FOCUS_GRAPH_SYMBOL_LIMIT) {
  let focus = new Set(files);
  let symbols = [];
  let seen = new Set();
  for (let [id, node] of Object.entries(skeleton.n || {})) {
    if (!inFocus(focus, node?.f)) continue;
    seen.add(id);
    symbols.push({
      id,
      name: skeleton.L?.[id] || id,
      type: 'C',
      file: node.f,
      line: node.l || null,
      methods: node.m || [],
      properties: node.$ || 0,
    });
  }
  for (let [id, web] of Object.entries(skeleton.W || {})) {
    if (seen.has(id)) continue;
    let webFiles = [web.file, web.template, web.style].filter(Boolean);
    if (!webFiles.some(file => inFocus(focus, file))) continue;
    let node = skeleton.n?.[id] || {};
    seen.add(id);
    symbols.push({
      id,
      name: skeleton.L?.[id] || id,
      type: 'C',
      file: node.f || web.file || null,
      line: node.l || null,
      methods: node.m || [],
      properties: node.$ || 0,
      web: true,
    });
  }
  for (let [file, ids] of Object.entries(skeleton.X || {})) {
    if (!inFocus(focus, file)) continue;
    for (let id of ids || []) {
      if (seen.has(id)) continue;
      seen.add(id);
      symbols.push({
        id,
        name: skeleton.L?.[id] || id,
        type: 'F',
        file,
      });
    }
  }
  return symbols.slice(0, limit);
}

/**
 * @param {object} skeleton
 * @param {string[]} files
 * @param {object[]} symbols
 * @returns {object[]}
 */
export function collectFocusWeb(skeleton = {}, files = [], symbols = []) {
  let focus = new Set(files);
  let symbolIds = new Set(symbols.map(symbol => symbol.id));
  let web = [];
  for (let [id, item] of Object.entries(skeleton.W || {})) {
    let webFiles = [item.file, item.template, item.style].filter(Boolean);
    if (!symbolIds.has(id) && !webFiles.some(file => inFocus(focus, file))) continue;
    web.push({
      symbol: id,
      name: skeleton.L?.[id] || id,
      ...item,
    });
  }
  return web.slice(0, FOCUS_GRAPH_SYMBOL_LIMIT);
}

/**
 * @param {object} skeleton
 * @param {string[]} files
 * @returns {{file: string, sources: string[]}[]}
 */
export function collectFocusImports(skeleton = {}, files = []) {
  let focus = new Set(files);
  return Object.entries(skeleton.I || {})
    .filter(([file, imports]) => inFocus(focus, file) && Array.isArray(imports))
    .map(([file, imports]) => ({
      file,
      sources: imports.map(item => item?.s || item).filter(Boolean),
    }));
}
