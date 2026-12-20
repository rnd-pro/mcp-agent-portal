#!/usr/bin/env node

// Type-checks web/ through jsconfig.json and compares the result with a checked-in baseline.
// TypeScript is not a project dependency: npx runs the pinned release below.
// The check fails when a file gains errors of a code, and when the baseline still lists errors
// that are gone, so a fixed error cannot be traded for a new one later.
// Usage: npm run types; after fixing errors: npm run types -- --update

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TYPESCRIPT_VERSION = '5.9.3';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = path.join(repoRoot, 'scripts', 'web-types-baseline.json');
const projectFile = 'jsconfig.json';
// Workspace packages are separate repositories with their own checks.
const externalPrefixes = [
  'packages/',
  'node_modules/',
];
const diagnosticPattern = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;

/**
 * @typedef {{
 *   file: string,
 *   line: number,
 *   column: number,
 *   code: string,
 *   message: string,
 * }} TypeDiagnostic
 */

/** @typedef {Record<string, Record<string, number>>} ErrorCounts */

/**
 * @param {string} output
 * @returns {{ diagnostics: TypeDiagnostic[], unparsed: string[] }}
 */
export function parseDiagnostics(output) {
  /** @type {TypeDiagnostic[]} */
  let diagnostics = [];
  /** @type {string[]} */
  let unparsed = [];
  for (let line of output.split('\n')) {
    let match = line.match(diagnosticPattern);
    if (match) {
      diagnostics.push({
        file: match[1].split(path.sep).join('/'),
        line: Number(match[2]),
        column: Number(match[3]),
        code: match[4],
        message: match[5],
      });
    } else if (/\berror TS\d+/.test(line)) {
      unparsed.push(line);
    }
  }
  return {
    diagnostics,
    unparsed,
  };
}

/**
 * @param {TypeDiagnostic} diagnostic
 */
export function isOwnedDiagnostic(diagnostic) {
  return !externalPrefixes.some((prefix) => diagnostic.file.startsWith(prefix));
}

/**
 * @param {TypeDiagnostic[]} diagnostics
 * @returns {ErrorCounts}
 */
export function countErrors(diagnostics) {
  /** @type {ErrorCounts} */
  let counts = {};
  for (let { file, code } of diagnostics) {
    counts[file] ||= {};
    counts[file][code] = (counts[file][code] || 0) + 1;
  }
  return sortCounts(counts);
}

/**
 * @param {ErrorCounts} counts
 * @returns {ErrorCounts}
 */
function sortCounts(counts) {
  /** @type {ErrorCounts} */
  let sorted = {};
  for (let file of Object.keys(counts).sort()) {
    sorted[file] = {};
    for (let code of Object.keys(counts[file]).sort()) {
      sorted[file][code] = counts[file][code];
    }
  }
  return sorted;
}

/**
 * @param {ErrorCounts} baseline
 * @param {ErrorCounts} current
 */
export function compareCounts(baseline, current) {
  let added = [];
  let removed = [];
  let files = new Set([
    ...Object.keys(baseline),
    ...Object.keys(current),
  ]);
  for (let file of files) {
    let codes = new Set([
      ...Object.keys(baseline[file] || {}),
      ...Object.keys(current[file] || {}),
    ]);
    for (let code of codes) {
      let before = baseline[file]?.[code] || 0;
      let after = current[file]?.[code] || 0;
      if (after > before) {
        added.push({
          file,
          code,
          before,
          after,
        });
      } else if (after < before) {
        removed.push({
          file,
          code,
          before,
          after,
        });
      }
    }
  }
  return {
    added,
    removed,
  };
}

/**
 * @param {ErrorCounts} counts
 */
function sumCounts(counts) {
  return Object.values(counts)
    .flatMap((codes) => Object.values(codes))
    .reduce((sum, count) => sum + count, 0);
}

function runTypeScript() {
  let result = spawnSync('npx', [
    '--yes',
    '--package',
    `typescript@${TYPESCRIPT_VERSION}`,
    '--',
    'tsc',
    '-p',
    projectFile,
    '--pretty',
    'false',
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    console.error(`types: could not start TypeScript ${TYPESCRIPT_VERSION} through npx: ${result.error.message}`);
    process.exit(2);
  }
  return result;
}

function readBaseline() {
  try {
    return JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    console.error(`types: cannot read ${path.relative(repoRoot, baselinePath)}: ${message}`);
    process.exit(2);
  }
}

function main() {
  let update = process.argv.includes('--update');
  let result = runTypeScript();
  let { diagnostics, unparsed } = parseDiagnostics(result.stdout);
  if (unparsed.length || (result.status !== 0 && diagnostics.length === 0)) {
    console.error('types: TypeScript did not produce a usable report:');
    console.error([
      ...unparsed,
      result.stderr,
    ].join('\n').trim());
    process.exit(2);
  }

  let owned = diagnostics.filter(isOwnedDiagnostic);
  let current = countErrors(owned);
  let externalCount = diagnostics.length - owned.length;

  if (update) {
    let baseline = {
      typescript: TYPESCRIPT_VERSION,
      project: projectFile,
      total: owned.length,
      files: current,
    };
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`types: baseline written with ${owned.length} errors in ${Object.keys(current).length} files.`);
    return;
  }

  let baseline = readBaseline();
  if (baseline.typescript !== TYPESCRIPT_VERSION) {
    console.error(`types: the baseline was made with TypeScript ${baseline.typescript}, the check runs ${TYPESCRIPT_VERSION}. Run npm run types -- --update and review the diff.`);
    process.exit(1);
  }

  let { added, removed } = compareCounts(baseline.files, current);
  for (let { file, code, before, after } of added) {
    console.error(`New ${code} in ${file}: ${before} -> ${after}`);
    for (let diagnostic of owned.filter((item) => item.file === file && item.code === code)) {
      console.error(`  ${diagnostic.file}(${diagnostic.line},${diagnostic.column}): ${diagnostic.message}`);
    }
  }
  for (let { file, code, before, after } of removed) {
    console.error(`Fixed ${code} in ${file}: ${before} -> ${after}`);
  }

  let total = sumCounts(current);
  console.log(`types: ${total} errors in Portal files (baseline ${baseline.total}); ${externalCount} more in workspace packages, not counted.`);
  if (added.length) {
    console.error('types: new type errors. Fix them; the baseline only lists errors that existed before.');
    process.exit(1);
  }
  if (removed.length) {
    console.error('types: errors were fixed. Lower the baseline with npm run types -- --update and commit it.');
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
