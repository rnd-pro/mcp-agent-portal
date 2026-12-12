// Fixed uncommitted change set for the Changes section of the demo, which has no Git working tree.

function patch(lines) {
  return `${lines.join('\n')}\n`;
}

const DIFFS = {
  'staged:src/node/report-builder.js': patch([
    'diff --git a/src/node/report-builder.js b/src/node/report-builder.js',
    'new file mode 100644',
    'index 0000000..3b18e51',
    '--- /dev/null',
    '+++ b/src/node/report-builder.js',
    '@@ -0,0 +1,5 @@',
    '+export function buildReport(items) {',
    '+  let lines = items.map((item) => item.title);',
    '+  lines.unshift(REPORT_TITLE);',
    '+  return lines;',
    '+}',
  ]),
  'staged:README.md': patch([
    'diff --git a/README.md b/README.md',
    'index 4f1c2aa..8d0e7b3 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -12,7 +12,10 @@ Agent Portal runs a web dashboard next to the MCP gateway.',
    ' ## Features',
    ' ',
    ' - Agent chats with live task progress',
    '-- File explorer with code view',
    '+- File explorer with code view',
    '+- Changes view for uncommitted Git changes',
    '+',
    '+Reports are written by the report builder.',
    ' ',
    ' ## Install',
    ' ',
  ]),
  'staged:docs/guide.md': patch([
    'diff --git a/docs/setup.md b/docs/guide.md',
    'similarity 88%',
    'rename from docs/setup.md',
    'rename to docs/guide.md',
    'index 1a2b3c4..5d6e7f8 100644',
    '--- a/docs/setup.md',
    '+++ b/docs/guide.md',
    '@@ -1,4 +1,4 @@',
    '-# Setup',
    '+# Guide',
    ' ',
    ' Install the package and open the dashboard.',
    ' ',
  ]),
  'unstaged:web/stats.js': patch([
    'diff --git a/web/stats.js b/web/stats.js',
    'index 9e8d7c6..b5a4f3e 100644',
    '--- a/web/stats.js',
    '+++ b/web/stats.js',
    '@@ -1,7 +1,8 @@',
    ' export function formatCount(value) {',
    '-  return String(value);',
    '+  return value.toLocaleString();',
    ' }',
    ' ',
    ' export function formatRatio(part, total) {',
    '-  return part / total;',
    '+  let ratio = total ? part / total : 0;',
    '+  return Math.round(ratio * 100);',
    ' }',
  ]),
  'unstaged:web/legacy.css': patch([
    'diff --git a/web/legacy.css b/web/legacy.css',
    'deleted file mode 100644',
    'index 7c6b5a4..0000000',
    '--- a/web/legacy.css',
    '+++ /dev/null',
    '@@ -1,4 +0,0 @@',
    '-.legacy-panel {',
    '-  display: block;',
    '-  padding: 8px;',
    '-}',
  ]),
  'unstaged:assets/logo.png': patch([
    'diff --git a/assets/logo.png b/assets/logo.png',
    'index 0a1b2c3..4d5e6f7 100644',
    'Binary files a/assets/logo.png and b/assets/logo.png differ',
  ]),
  'untracked:notes/todo.md': patch([
    'diff --git a/notes/todo.md b/notes/todo.md',
    'new file mode 100644',
    'index 0000000..e69de29',
    '--- /dev/null',
    '+++ b/notes/todo.md',
    '@@ -0,0 +1,3 @@',
    '+# Todo',
    '+',
    '+- Review the report builder',
  ]),
};

const STAGED = [
  {
    path: 'src/node/report-builder.js',
    oldPath: null,
    status: 'added',
    area: 'staged',
    additions: 5,
    deletions: 0,
    binary: false,
  },
  {
    path: 'README.md',
    oldPath: null,
    status: 'modified',
    area: 'staged',
    additions: 4,
    deletions: 1,
    binary: false,
  },
  {
    path: 'docs/guide.md',
    oldPath: 'docs/setup.md',
    status: 'renamed',
    area: 'staged',
    additions: 1,
    deletions: 1,
    binary: false,
  },
];

const UNSTAGED = [
  {
    path: 'web/stats.js',
    oldPath: null,
    status: 'modified',
    area: 'unstaged',
    additions: 3,
    deletions: 2,
    binary: false,
  },
  {
    path: 'web/legacy.css',
    oldPath: null,
    status: 'deleted',
    area: 'unstaged',
    additions: 0,
    deletions: 4,
    binary: false,
  },
  {
    path: 'assets/logo.png',
    oldPath: null,
    status: 'modified',
    area: 'unstaged',
    additions: null,
    deletions: null,
    binary: true,
  },
  {
    path: 'notes/todo.md',
    oldPath: null,
    status: 'untracked',
    area: 'untracked',
    additions: 3,
    deletions: 0,
    binary: false,
  },
];

export function demoGitChanges() {
  let files = [
    ...STAGED,
    ...UNSTAGED,
  ];
  return {
    ok: true,
    demoMode: true,
    repository: true,
    branch: 'main',
    head: 'a1b2c3d',
    staged: STAGED,
    unstaged: UNSTAGED,
    totals: {
      files: files.length,
      additions: files.reduce((sum, file) => sum + (file.additions || 0), 0),
      deletions: files.reduce((sum, file) => sum + (file.deletions || 0), 0),
    },
    truncated: false,
  };
}

/**
 * @param {{ path?: string|null, area?: string|null }} request
 */
export function demoGitDiff({ path, area }) {
  let patch = DIFFS[`${area || 'unstaged'}:${path}`];
  if (patch === undefined) {
    return {
      error: `No demo change for ${path}`,
    };
  }
  let lineCount = patch.split('\n').length - 1;
  return {
    ok: true,
    demoMode: true,
    path,
    oldPath: [
      ...STAGED,
      ...UNSTAGED,
    ].find((file) => file.path === path && file.area === area)?.oldPath || null,
    area,
    binary: patch.includes('\nBinary files '),
    empty: false,
    patch,
    truncated: false,
    totalLines: lineCount,
    shownLines: lineCount,
  };
}
