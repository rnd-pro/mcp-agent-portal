#!/usr/bin/env node

// Counts hard-coded style values in the Portal stylesheets (web/**/*.css.js and web/style.css) and compares them
// with a checked-in budget per file that only goes down:
// - geometry: spacing, size, radius and font-size literals reported by the symbiote-ui validator (validateComponent);
// - weights: numeric font-weight values instead of the type tokens;
// - uppercase: text-transform: uppercase instead of the header levels' sentence case.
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
];

/** @typedef {{ geometry: number, weights: number, uppercase: number }} StyleCounts */

/**
 * @param {string} dir
 * @returns {string[]}
 */
function styleFiles(dir) {
  let files = [];
  for (let entry of readdirSync(dir, { withFileTypes: true })) {
    let full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...styleFiles(full));
    } else if (entry.name.endsWith('.css.js') || entry.name === 'style.css') {
      files.push(full);
    }
  }
  return files;
}

/**
 * @param {string} css
 * @param {string} file
 * @returns {StyleCounts}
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

/** @returns {Record<string, StyleCounts>} */
export function countPortalStyles() {
  /** @type {Record<string, StyleCounts>} */
  let counts = {};
  for (let full of styleFiles(path.join(repoRoot, 'web'))) {
    let file = path.relative(repoRoot, full).split(path.sep).join('/');
    let fileCounts = countStyleFile(readFileSync(full, 'utf8'), file);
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
