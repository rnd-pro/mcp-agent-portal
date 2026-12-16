import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkUndocumentedFile } from '../../packages/project-graph-mcp/src/analysis/undocumented.js';
import { git } from './git-command.js';
import { changedPaths, manifestRefusal, splitChangedPaths } from './workflow-commit-gate.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';
import { excludeLocalArtifacts } from './workflow-worktree-excludes.js';

// Commit review checks for the /commit gate: security and hygiene checks (forbidden secrets, private
// evidence, scratch artifacts, manifest validity) remain hard blockers. Code quality tools (Project Graph
// JSDoc check, undocumented exports, doc-sync hints) are strictly advisory (ok: true, advisory: true) so
// tools inform the orchestrator and auditor without hard-blocking commits.

const PROJECT_GRAPH_CLI = fileURLToPath(new URL('../../packages/project-graph-mcp/src/network/server.js', import.meta.url));
const JS_FILE = /\.(c|m)?js$/;
const BEHAVIOR_FILE = /^src\//;
const DOC_FILE = /\.md$/i;
const UNDOCUMENTED_LEVEL = 'all';
const EXPORTED_NAME = /export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let)\s+([A-Za-z_$][\w$]*)/g;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const PROJECT_GRAPH_TIMEOUT_MS = 120_000;

function runProjectGraph(worktreePath, args) {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [PROJECT_GRAPH_CLI, ...args],
      { cwd: worktreePath, timeout: PROJECT_GRAPH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, detail: `project-graph ${args.join(' ')} failed: ${(stderr || error.message).trim()}` });
          return;
        }
        try {
          resolve({ ok: true, data: JSON.parse(stdout) });
        } catch {
          resolve({ ok: false, detail: `project-graph ${args.join(' ')} printed no JSON` });
        }
      },
    );
  });
}

// Maps each manifest file to the set of its added or changed line numbers; a new file maps to null (all lines).
async function changedLineMap(worktreePath, entries) {
  let lines = new Map();
  for (let entry of entries.filter(item => item.kind === 'added')) lines.set(entry.path, null);
  let tracked = entries.filter(item => item.kind !== 'added').map(item => item.path);
  if (!tracked.length) return lines;
  let diff = await git(['diff', '-U0', '--no-color', '--no-ext-diff', 'HEAD', '--', ...tracked], worktreePath, { timeout: 30_000 });
  if (!diff.ok) return null;
  let file = null;
  for (let text of diff.stdout.split('\n')) {
    if (text.startsWith('+++ ')) {
      file = text.startsWith('+++ b/') ? text.slice('+++ b/'.length) : null;
      if (file && !lines.has(file)) lines.set(file, new Set());
      continue;
    }
    let hunk = text.match(HUNK_HEADER);
    if (!hunk || !file || lines.get(file) === null) continue;
    let start = Number(hunk[1]);
    let count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let line = start; line < start + count; line += 1) lines.get(file).add(line);
  }
  return lines;
}

function inChangedLines(item, lines) {
  let file = (item?.file ?? item?.path ?? '').replace(/\\/g, '/');
  if (!lines.has(file)) return false;
  let fileLines = lines.get(file);
  return fileLines === null || !item.line || fileLines.has(item.line);
}

async function jsdocCheck(worktreePath, lines) {
  let res = await runProjectGraph(worktreePath, ['jsdoc-check']);
  if (!res.ok) return { ok: true, advisory: true, detail: `advisory: jsdoc-check skipped (${res.detail})` };
  let issues = (res.data.issues ?? []).filter(issue => inChangedLines(issue, lines));
  if (!issues.length) return { ok: true, advisory: true, detail: 'no JSDoc issues on the changed lines' };
  let first = issues[0];
  return {
    ok: true,
    advisory: true,
    detail: `advisory: ${issues.length} JSDoc issue(s) on the changed lines, first ${first.file}:${first.line}`,
  };
}

async function undocumentedCheck(worktreePath, entries, lines) {
  let items = [];
  for (let entry of entries.filter(item => JS_FILE.test(item.path) && item.kind !== 'removed')) {
    let source = await fs.readFile(path.join(worktreePath, entry.path), 'utf-8').catch(() => null);
    if (source === null) return { ok: true, advisory: true, detail: `advisory: cannot read ${entry.path} for undocumented check` };
    let exported = new Set([...source.matchAll(EXPORTED_NAME)].map(match => match[1]));
    items.push(...checkUndocumentedFile(source, entry.path, UNDOCUMENTED_LEVEL)
      .filter(item => exported.has(item.name) && inChangedLines(item, lines)));
  }
  return items.length
    ? { ok: true, advisory: true, detail: `advisory: ${items.length} undocumented export(s) on the changed lines` }
    : { ok: true, advisory: true, detail: 'no undocumented exports on the changed lines' };
}

/**
 * Security/hygiene check for forbidden artifacts (hard blocker) plus advisory doc-sync hint when files under
 * src/ change without a Markdown file. Tools advise; the orchestrator and auditor decide documentation scope.
 * @param {Iterable<string>} files
 * @param {string|null} [docsReason]
 * @returns {{ ok: boolean, advisory?: boolean, detail: string }}
 */
export function documentationCheck(files, docsReason = null) {
  let paths = [...files];
  let forbidden = paths.filter(isCommitForbiddenPath);
  if (forbidden.length) return { ok: false, detail: `forbidden artifacts in the manifest: ${forbidden.join(', ')}` };
  let behavior = paths.filter(file => BEHAVIOR_FILE.test(file));
  if (!behavior.length || paths.some(file => DOC_FILE.test(file))) {
    return { ok: true, detail: 'no behavior change under src/ without a documentation file' };
  }
  if (String(docsReason ?? '').trim()) return { ok: true, detail: `no documentation file; reviewed reason: ${docsReason.trim()}` };
  return {
    ok: true,
    advisory: true,
    detail: `advisory: behavior files changed without a documentation file (${behavior.join(', ')}); auditor/orchestrator decides whether docs need an update`,
  };
}

/**
 * The checks commit_review computes over the reviewed manifest and passes to reviewCardCommit, which stores the approval commit_card verifies.
 * @param {{ worktreePath: string, manifest: string[], docsReason?: string|null }} input
 * @returns {Promise<Record<string, { ok: boolean, detail: string }>>}
 */
export async function runCommitReviewChecks({ worktreePath, manifest, docsReason = null }) {
  await excludeLocalArtifacts(worktreePath);
  let refusal = manifestRefusal(manifest);
  if (refusal) {
    let detail = refusal;
    return { jsdoc: { ok: false, detail }, undocumented: { ok: false, detail }, documentation: { ok: false, detail } };
  }
  let changed = await changedPaths(worktreePath);
  if (!changed.ok) {
    let detail = `git status failed: ${changed.detail}`;
    return { jsdoc: { ok: false, detail }, undocumented: { ok: false, detail }, documentation: { ok: false, detail } };
  }
  let { manifest: entries } = splitChangedPaths(changed.entries, manifest);
  let lines = await changedLineMap(worktreePath, entries);
  let files = new Set(entries.map(entry => entry.path));
  if (!lines) {
    let detail = 'advisory: git diff failed; skipped line-scoped JSDoc/undocumented hints';
    return { jsdoc: { ok: true, advisory: true, detail }, undocumented: { ok: true, advisory: true, detail }, documentation: documentationCheck(files, docsReason) };
  }
  let [jsdoc, undocumented] = await Promise.all([
    jsdocCheck(worktreePath, lines),
    undocumentedCheck(worktreePath, entries, lines),
  ]);
  return { jsdoc, undocumented, documentation: documentationCheck(files, docsReason) };
}
