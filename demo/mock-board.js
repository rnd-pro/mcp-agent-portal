/**
 * mock-board.js - Invented workflow board of the demo, in the shape of GET /api/workflow-board.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BOARD_ID = 'agent-workflow-default';

const COLUMNS = [
  { id: 'ideas', title: 'Ideas / Inbox', entryPoint: true },
  { id: 'backlog', title: 'Backlog' },
  { id: 'ready', title: 'Tasks' },
  { id: 'in-progress', title: 'In Progress' },
  { id: 'quality-audit', title: 'Quality Audit' },
  { id: 'commit-publish', title: 'Commit / Publish' },
  { id: 'done', title: 'Done' },
];

export const agents = [
  { slug: 'orchestrator', icon: 'hub', color: '#4c8bf5', role: 'orchestrator', description: 'Plans the work and delegates it.' },
  { slug: 'frontend-engineer', icon: 'web', color: '#e8710a', role: 'coder', description: 'Implements interface changes.' },
  { slug: 'backend-engineer', icon: 'dns', color: '#34a853', role: 'coder', description: 'Implements server changes.' },
  { slug: 'code-reviewer', icon: 'rate_review', color: '#9334e6', role: 'reviewer', description: 'Reviews diffs and tests.' },
];

/**
 * @param {string} id
 * @param {string} columnId
 * @param {string} title
 * @param {Record<string, any>} details `age` is the time since the last change; `run` is the status of the newest run
 */
function card(id, columnId, title, { age, run, checks = {}, ...details }) {
  let updatedAt = Date.now() - age;
  return {
    schema: 'workflow-card/v2',
    id,
    boardId: BOARD_ID,
    columnId,
    title,
    kind: 'work-item',
    priority: 'normal',
    projectId: 'agent-portal',
    owner: 'orchestrator',
    lifecycle: run === 'running' ? 'running' : 'idle',
    version: 1,
    createdAt: updatedAt - 6 * HOUR,
    updatedAt,
    checks,
    runs: run ? [
      {
        id: `run-${id}`,
        cardId: id,
        status: run,
        startedAt: updatedAt - 12 * MINUTE,
        updatedAt,
        completedAt: run === 'running' ? null : updatedAt,
      },
    ] : [],
    events: [
      {
        id: `event-${id}`,
        type: 'transition',
        actor: 'orchestrator',
        toColumnId: columnId,
        timestamp: updatedAt,
      },
    ],
    dependsOn: [],
    childCardIds: [],
    ...details,
  };
}

let cards = [
  card('demo-shortcuts', 'ideas', 'Keyboard shortcuts for switching project tabs', {
    age: 5 * HOUR,
    body: 'Let people move between open project tabs without the mouse.',
    priority: 'low',
  }),
  card('demo-export', 'backlog', 'Export a chat as Markdown', {
    age: 26 * HOUR,
    body: 'One action in the chat menu that saves the visible conversation.',
    acceptanceCriteria: ['Code blocks keep their language', 'Tool calls are folded'],
  }),
  card('demo-empty-states', 'ready', 'Consistent empty states in the side panels', {
    age: 3 * HOUR,
    body: 'Each panel explains what appears here and how to add the first item.',
    assignedAgent: 'frontend-engineer',
    acceptanceCriteria: ['Same layout in every panel', 'Text comes from the locale files'],
  }),
  card('demo-retry', 'ready', 'Retry a failed tool call from the chat', {
    age: 2 * HOUR,
    body: 'Show a retry action next to the error of the tool call.',
    projectId: 'agent-pool',
    assignedAgent: 'backend-engineer',
    priority: 'high',
  }),
  card('demo-search', 'in-progress', 'Search in the project file tree', {
    age: 4 * MINUTE,
    body: 'Filter the tree while typing and keep the parent folders visible.',
    assignedAgent: 'frontend-engineer',
    priority: 'high',
    run: 'running',
    entityRefs: { chatId: 'chat-1' },
    files: ['web/panels/FileTree/FileTree.js'],
    acceptanceCriteria: ['Matches are highlighted', 'Escape clears the filter'],
  }),
  card('demo-graph-cache', 'in-progress', 'Reuse the parsed graph between requests', {
    age: 11 * MINUTE,
    body: 'Parse only the files that changed since the last request.',
    projectId: 'project-graph',
    assignedAgent: 'backend-engineer',
    run: 'running',
  }),
  card('demo-contrast', 'quality-audit', 'Check the contrast of status colors', {
    age: 40 * MINUTE,
    body: 'Status text must stay readable in the dark and the light mode.',
    projectId: 'symbiote-ui',
    assignedAgent: 'code-reviewer',
    run: 'completed',
    checks: { tests: 'passed', review: 'pending' },
  }),
  card('demo-release-notes', 'commit-publish', 'Release notes for the next version', {
    age: 90 * MINUTE,
    body: 'Collect the user-visible changes in the changelog.',
    assignedAgent: 'orchestrator',
    run: 'completed',
    checks: { tests: 'passed', review: 'passed' },
  }),
  card('demo-tab-order', 'done', 'Remember the order of project tabs', {
    age: 30 * HOUR,
    body: 'The order survives a reload.',
    assignedAgent: 'frontend-engineer',
    lifecycle: 'done',
    run: 'completed',
    checks: { tests: 'passed', review: 'passed' },
  }),
];

/**
 * @param {string | null} [projectId] null for all projects
 */
export function boardProjection(projectId = null) {
  let shown = cards.filter(item => !projectId || item.projectId === projectId);
  let columns = COLUMNS.map(column => ({
    ...column,
    cards: shown.filter(item => item.columnId === column.id),
  }));
  return {
    schema: 'workflow-board-projection/v2',
    board: {
      id: BOARD_ID,
      title: 'Agent Workflow',
      mode: 'passive',
      columns: COLUMNS,
      version: 1,
    },
    boardId: BOARD_ID,
    scope: { projectId },
    columns,
    cards: shown,
    counts: Object.fromEntries(columns.map(column => [column.id, column.cards.length])),
    queue: { depth: 0, waiting: {}, waitingCount: 0 },
    orchestrators: [],
    events: [],
    version: 1,
  };
}

/**
 * @param {string | null} id
 */
export function boardCard(id) {
  return cards.find(item => item.id === id) ?? null;
}

/**
 * Moves a card for this visit; a reload restores the board.
 * @param {string} id
 * @param {string} columnId
 */
export function moveBoardCard(id, columnId) {
  let moved = boardCard(id);
  if (!moved) return null;
  moved.columnId = columnId;
  moved.updatedAt = Date.now();
  moved.version += 1;
  return moved;
}
