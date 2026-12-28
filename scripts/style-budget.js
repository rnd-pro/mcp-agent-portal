#!/usr/bin/env node

// Counts hard-coded style values in the Portal web sources and compares them with a checked-in budget per file that
// only goes down. In the stylesheets (web/**/*.css.js and web/style.css):
// - geometry: spacing, size, radius and font-size literals reported by the symbiote-ui validator (validateComponent);
// - weights: numeric font-weight values instead of the type tokens;
// - uppercase: text-transform: uppercase instead of the header levels' sentence case.
// In every web/**/*.js and *.css file, because styles also live in component modules:
// - colors: hex and functional color literals, also as a var() fallback, which the symbiote-ui linter allows;
// - fonts: font families other than var(--sn-font) and var(--sn-font-mono) without a fallback.
// Named colors and unknown families in the font shorthand are not counted.
// A file over its budget (or a new file with any count) fails test/unit/style-budget.test.js.
// Usage: node scripts/style-budget.js; after lowering counts: node scripts/style-budget.js --update

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateComponent } from 'symbiote-ui/discover';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BUDGET_PATH = path.join(repoRoot, 'scripts', 'style-budget.json');
const SKIPPED_DIRS = new Set([
  'playground',
  'vendor',
]);
const METRICS = [
  'geometry',
  'weights',
  'uppercase',
  'colors',
  'fonts',
];
const COMMENTS = /(?<![\w*'"])\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm;
// Not colors: a private member or an id selector (at the start of a statement, or followed by a parenthesis, a brace,
// an equals sign or `in`), a member access, a link or element id, an HTML entity and a task number.
const NOT_A_COLOR = /(?<!(?:^|[;{]|\}\s*\n)\s*|[&/.\w]|(?:href=|url\(|querySelector(?:All)?\()['"`]?|\b(?:static|task|issue|PR)\s)/;
const HEX_COLOR = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-]|\s*(?:[({=]|in\b))/;
const COLOR_FUNCTION = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(\s*[\d.]/;
const COLOR_LITERAL = new RegExp(`${NOT_A_COLOR.source}${HEX_COLOR.source}|${COLOR_FUNCTION.source}`, 'gi');
const FONT_LITERAL = new RegExp([
  /font-family\s*:(?!\s*(?:var\(--sn-font(?:-mono)?\)|inherit|unset)\s*(?:!important\s*)?(?:[;}\n'"`]|$))\s*[^;}\n]+/,
  /fontFamily\s*[:=]\s*(['"`])(?!(?:var\(--sn-font(?:-mono)?\)|inherit)\1)[^\n]+/,
  /var\(--[\w-]*font(?:-family|-mono)?\s*,[^\n]*/,
  /(?<![\w-])(?:ui-monospace|monospace|sans-serif|-apple-system|SFMono-Regular|SF Mono|JetBrains Mono|Fira Code|Menlo|Monaco|Consolas|Georgia)\b/,
].map((pattern) => pattern.source).join('|'), 'g');

/** @typedef {{ geometry: number, weights: number, uppercase: number }} StylesheetCounts */
/** @typedef {{ colors: number, fonts: number }} LiteralCounts */
/** @typedef {StylesheetCounts & LiteralCounts} StyleCounts */

/**
 * @param {string} dir
 * @returns {string[]}
 */
function sourceFiles(dir) {
  let files = [];
  for (let entry of readdirSync(dir, { withFileTypes: true })) {
    let full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.css')) {
      files.push(full);
    }
  }
  return files;
}

/**
 * @param {string} css
 * @param {string} file
 * @returns {StylesheetCounts}
 */
export function countStyleFile(css, file) {
  let geometry = validateComponent({ css, file }).findings.filter((finding) => finding.type === 'geometry-lint').length;
  let weights = [...css.matchAll(/(^|[;{\s])font-weight\s*:\s*\d{3}\s*[;}]/g)].length;
  let uppercase = [...css.matchAll(/text-transform\s*:\s*uppercase/g)].length;
  return {
    geometry,
    weights,
    uppercase,
  };
}

/**
 * @param {string} source
 * @returns {LiteralCounts}
 */
export function countLiterals(source) {
  let code = source.replace(COMMENTS, '');
  return {
    colors: [...code.matchAll(COLOR_LITERAL)].length,
    fonts: [...code.matchAll(FONT_LITERAL)].length,
  };
}

/** @returns {Record<string, StyleCounts>} */
export function countPortalStyles() {
  /** @type {Record<string, StyleCounts>} */
  let counts = {};
  for (let full of sourceFiles(path.join(repoRoot, 'web'))) {
    let file = path.relative(repoRoot, full).split(path.sep).join('/');
    let source = readFileSync(full, 'utf8');
    let isStylesheet = file.endsWith('.css.js') || path.basename(file) === 'style.css';
    let fileCounts = {
      ...(isStylesheet ? countStyleFile(source, file) : {
        geometry: 0,
        weights: 0,
        uppercase: 0,
      }),
      ...countLiterals(source),
    };
    if (METRICS.some((metric) => fileCounts[metric] > 0)) counts[file] = fileCounts;
  }
  return counts;
}

/** @returns {Record<string, StyleCounts>} */
export function readBudget() {
  return JSON.parse(readFileSync(BUDGET_PATH, 'utf8')).files;
}

/**
 * @param {Record<string, StyleCounts>} counts
 * @param {Record<string, StyleCounts>} budget
 * @returns {{ over: string[], under: string[] }}
 */
export function compareWithBudget(counts, budget) {
  let over = [];
  let under = [];
  for (let file of new Set([...Object.keys(counts), ...Object.keys(budget)])) {
    for (let metric of METRICS) {
      let count = counts[file]?.[metric] ?? 0;
      let allowed = budget[file]?.[metric] ?? 0;
      if (count > allowed) over.push(`${file}: ${metric} ${count} > budget ${allowed}`);
      if (count < allowed) under.push(`${file}: ${metric} ${count} < budget ${allowed}`);
    }
  }
  return {
    over,
    under,
  };
}

/** @param {Record<string, StyleCounts>} counts */
function totals(counts) {
  return Object.fromEntries(METRICS.map((metric) => [
    metric,
    Object.values(counts).reduce((sum, entry) => sum + entry[metric], 0),
  ]));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let counts = countPortalStyles();
  if (process.argv.includes('--update')) {
    let { over } = compareWithBudget(counts, readBudget());
    if (over.length) {
      console.error(`The budget only goes down; fix these first:\n${over.join('\n')}`);
      process.exit(1);
    }
    writeFileSync(BUDGET_PATH, `${JSON.stringify({ totals: totals(counts), files: counts }, null, 2)}\n`);
  }
  let { over, under } = compareWithBudget(counts, readBudget());
  console.log(`style budget: ${JSON.stringify(totals(counts))}`);
  for (let line of over) console.log(`over: ${line}`);
  for (let line of under) console.log(`lower the budget: ${line}`);
  process.exit(over.length ? 1 : 0);
}
