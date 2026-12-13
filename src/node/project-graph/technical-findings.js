// The technical context record as agents and Agent Pool read it: a compact prompt block tied to its
// revision, the `focus_graph` of the context package, and the run record's summary.

const LIST_LIMIT = 6;

function shortRevision(revision) {
  if (!revision) return 'unknown';
  return revision.dirty ? `${revision.sha.slice(0, 10)} with uncommitted changes ${revision.digest}` : revision.sha.slice(0, 10);
}

function listed(items, limit = LIST_LIMIT) {
  let shown = items.slice(0, limit);
  return items.length > limit ? [...shown, `+${items.length - limit} more`] : shown;
}

/** The standing instructions of the step, also when it found nothing to scan. */
const WORKING_RULES = [
  '- Before changing unfamiliar code, orient with Project Graph (skeleton of the directory, then usages and deps of the symbols you change, expand only the relevant ones). From the shell: `node <portal>/packages/project-graph-mcp/src/network/server.js skeleton <dir>` in the checkout root. Its `usages`, `deps` and `expand` only work in the same process as the skeleton (version 2.4.3), so as separate commands use the findings above or `git grep -n -w <name>`.',
  '- After editing, check the touched directories with `deadcode`, `complexity <dir> --min=10` and `similar <dir> --threshold=80`, and fix what your change introduced.',
  '- Verify a suspected issue (unused code, a missing caller) against its real consumers before acting: `git grep -n -w <name>` across the checkout, counting tests, .mjs files and method calls.',
  '- `skeleton` writes `.project-graph-cache.json` into the scanned directory; it stays out of the card commit, delete it when you are done. Do not run `analyze` (it writes `.context/`).',
  '- Report the commands you ran and what they found.',
];

/**
 * @param {object|null} record
 * @param {object} [options]
 * @param {boolean} [options.symbols] list the symbols of each directory (false when the `focus_graph` of the
 * context package carries them)
 * @returns {string} the prompt block, '' without a record
 */
export function formatTechnicalContext(record, { symbols = true } = {}) {
  if (!record) return '';
  let lines = [];
  if (record.skipped) {
    lines.push(`Technical context (Project Graph, model-free): not run, ${record.skipped.replaceAll('_', ' ')}.`);
  } else {
    let freshness = record.refreshed === false ? 'reused, the checkout is unchanged' : 'fresh';
    lines.push(`Technical context (Project Graph, model-free) at revision ${shortRevision(record.revision)} (${freshness}). Findings from another revision are stale: rerun the commands.`);
    if (record.staleRevision) lines.push(`- Refreshed: the previous findings were for ${record.staleRevision.slice(0, 10)}.`);
    if (record.error) lines.push(`- The graph session failed: ${record.error}`);
    for (let dir of record.orient ?? []) {
      let summary = dir.summary ? `${dir.summary.files ?? 0} files, ${dir.summary.classes ?? 0} classes, ${dir.summary.functions ?? 0} functions` : 'no summary';
      lines.push(`- skeleton ${dir.dir}: ${summary}`);
      for (let symbol of symbols ? dir.symbols.slice(0, LIST_LIMIT) : []) {
        let deps = dir.dependencies.find(item => item.symbol === symbol.id);
        let used = deps?.usedBy?.length ? ` used by ${listed(deps.usedBy, 4).join(', ')};` : '';
        let imports = deps?.imports?.length ? ` imports ${listed(deps.imports, 4).join(', ')}` : '';
        lines.push(`  - ${symbol.name} (${symbol.file}${symbol.line ? `:${symbol.line}` : ''})${used}${imports}`);
      }
      for (let item of dir.expanded ?? []) {
        lines.push(`  - expand ${item.symbol}: ${item.type} at ${item.file}:${item.line}, calls ${listed(item.calls, 8).join(', ') || 'nothing'}`);
      }
    }
    for (let item of record.consumers ?? []) {
      let kinds = Object.entries(item.kinds).filter(([, count]) => count).map(([kind, count]) => `${count} ${kind}`).join(', ');
      lines.push(`- consumers of ${item.symbol}: ${item.count}${kinds ? ` (${kinds})` : ''}${item.consumers.length ? `: ${item.consumers.slice(0, 3).join(', ')}` : ''}`);
    }
    if (record.check) {
      let { deadcode, complexity, similar } = record.check;
      lines.push(`- Checks of the touched files (${listed(record.scope.files).join(', ')}):`);
      for (let item of deadcode) {
        let verdict = item.verdict === 'used'
          ? `reported unused, but used: ${item.consumers.slice(0, 2).join(', ')}`
          : 'no consumer in the checkout';
        lines.push(`  - deadcode ${item.type} ${item.name} (${item.file}:${item.line}): ${verdict}`);
      }
      for (let item of complexity.slice(0, LIST_LIMIT)) {
        lines.push(`  - complexity ${item.complexity} (${item.rating}) ${item.name} (${item.file}:${item.line})`);
      }
      for (let pair of similar.slice(0, LIST_LIMIT)) {
        lines.push(`  - similar ${pair.similarity}%: ${pair.a} ~ ${pair.b}`);
      }
      if (!deadcode.length && !complexity.length && !similar.length) lines.push('  - nothing found');
    }
    lines.push(`- Commands: ${listed((record.commands ?? []).map(item => item.command), 12).join('; ')}`);
  }
  return ['', '', ...lines, ...WORKING_RULES].join('\n');
}

/**
 * The orient findings in the `focus_graph` shape Agent Pool renders into the context package.
 *
 * @param {object|null} record
 * @returns {object|null}
 */
export function focusGraphOf(record) {
  if (!record?.orient?.length) return null;
  return {
    revision: record.revision?.key ?? null,
    files: record.scope.files,
    symbols: record.orient.flatMap(dir => dir.symbols),
    imports: record.orient.flatMap(dir => dir.imports),
    web: record.orient.flatMap(dir => dir.web),
    dependencies: record.orient.flatMap(dir => dir.dependencies),
  };
}

/**
 * What a run keeps of the step: enough to show and audit it, without the full findings.
 *
 * @param {object|null} record
 * @returns {object|null}
 */
export function technicalContextSummary(record) {
  if (!record) return null;
  return {
    phase: record.phase,
    at: record.at,
    revision: record.revision?.key ?? null,
    skipped: record.skipped ?? null,
    refreshed: record.refreshed ?? null,
    staleRevision: record.staleRevision ?? null,
    scope: record.scope ?? null,
    commands: (record.commands ?? []).map(item => item.command),
    findings: record.check
      ? {
        deadcode: record.check.deadcode.map(item => `${item.name}:${item.verdict}`),
        complexity: record.check.complexity.length,
        similar: record.check.similar.length,
      }
      : {
        symbols: (record.orient ?? []).reduce((sum, dir) => sum + dir.symbols.length, 0),
        consumers: (record.consumers ?? []).length,
      },
    cacheFilesRemoved: record.cacheFilesRemoved ?? [],
    error: record.error ?? null,
    ms: record.ms ?? null,
  };
}
