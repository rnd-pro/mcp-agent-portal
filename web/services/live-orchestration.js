import { byId, recordProjectId } from '../common/project-scope.js';
import { hasMainReturn } from '../common/main-return.js';
import { processNode, processEdge, PROCESS_COLORS } from './agent-process-graph.js';

export const LIVE_KEYS = [
  'projects', 'projectOrchestrators', 'orchestrationMain', 'orchestratorInboxes',
  'workflowCards', 'workflowBoards', 'workflowRuns', 'tasks', 'chats',
];

const ACTIVE = new Set([
  'running', 'requested', 'recovering', 'queued', 'waiting', 'starting', 'pending', 'paused',
]);
const RECENT_TASKS = 6;
const TOOLS_PER_TASK = 3;
const STYLES = {
  main: ['goal', 'hub'],
  project: ['file', 'folder'],
  orchestrator: ['agent', 'supervisor_account'],
  card: ['task', 'view_kanban'],
  run: ['parallel', 'play_circle'],
  agent: ['childAgent', 'smart_toy'],
  tool: ['tool', 'build'],
  memory: ['prompt', 'menu_book'],
  mcp: ['tool', 'extension'],
  approval: ['fallback', 'approval'],
  operation: ['merge', 'memory'],
};

function key(value) {
  return typeof value === 'string' && /^[\w.:/@+-]{1,160}$/.test(value) ? value : '';
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function activity(record) {
  return Math.max(
    record.lastEventAt || 0, record.updatedAt || 0, record.completedAt || 0, record.startedAt || 0,
  );
}

function roleFields(record, chat, run) {
  let routing = record.routing || run?.routing;
  let skills = record.preparation?.skills || run?.preparation?.skills;
  return {
    role: key(record.agentSlug || record.slug || run?.roleRouting?.agent || routing?.role || chat?.agent),
    model: key(record.model || routing?.model || chat?.model),
    skill: key(record.skill) || list(skills?.delivered).map(key).filter(Boolean).join(', '),
    workspace: record.cwd || run?.workingDir,
    resources: key(record.resourceGroup || chat?.resource_group),
    pid: Number.isInteger(record.pid) ? record.pid : null,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    updatedAt: activity(record),
    status: key(record.status),
    wait: key(record.waitReason || run?.liveWorkerWait?.reason),
  };
}

function uniqueIndex(entries) {
  let index = new Map();
  for (let [id, owner] of entries) {
    if (!id) continue;
    index.set(id, index.has(id) && index.get(id) !== owner ? null : owner);
  }
  return index;
}

function toolKind(name) {
  if (/team[-_]memory/i.test(name)) return 'memory';
  if (/(^|[:_.-])mcp([:_.-]|$)/i.test(name)) return 'mcp';
  return 'tool';
}

// Calls can be present in both the task log and the monitor. Only explicit identifiers join records.
function currentTools(tasks, monitor) {
  let bySession = uniqueIndex(Object.entries(tasks).map(([id, task]) => [task.sessionId, id]));
  let byChat = uniqueIndex(Object.entries(tasks).map(([id, task]) => [task.chatId, id]));
  let calls = new Map();
  let record = (taskId, event) => {
    let name = key(event.tool || event.name);
    if (!taskId || !name || !['tool_call', 'tool_use', 'tool_result'].includes(event.type)) return;
    let callId = event.callId || event.call_id || event.toolCallId;
    let token = key(callId) || Number(event.seq) || Number(event.ts);
    if (!token) return;
    let id = `tool:${taskId}:${name}:${token}`;
    let result = event.success === false ? 'error' : 'completed';
    let status = key(event.status) || (event.type === 'tool_result' ? result : '');
    let previous = calls.get(id);
    if (previous && ['completed', 'done', 'failed', 'error', 'cancelled', 'lost'].includes(previous.status)) return;
    calls.set(id, { id, taskId, name, status, updatedAt: event.ts || 0 });
  };
  for (let [taskId, task] of Object.entries(tasks)) {
    for (let event of list(task.events).slice(-48)) record(taskId, event);
  }
  for (let event of list(monitor).slice(-100)) {
    let taskId = event.taskId || event.task_id || bySession.get(event.sessionId) || byChat.get(event.chatId);
    if (tasks[taskId]) record(taskId, event);
  }
  return [...calls.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

function graphBuilder(label) {
  let nodes = new Map();
  let edges = new Map();
  function add(id, kind, title, details) {
    let [type, icon] = STYLES[kind];
    let summary = details.wait || details.stage || details.model;
    let description = [details.status, summary].filter(Boolean).join(' · ');
    nodes.set(id, processNode({
      id, kind, label: title || label(kind), type, icon,
      color: PROCESS_COLORS[['error', 'failed'].includes(details.status) ? 'error' : type],
      state: { status: details.status }, params: details, metadata: { description },
    }));
  }
  function link(from, to, kind) {
    if (!from || !to || from === to) return;
    let edge = processEdge({ from, to, kind, label: label(kind) });
    edges.set(edge.id, edge);
  }
  function finish() {
    return {
      version: 'graph-model-v1',
      nodes: [...nodes.values()],
      edges: [...edges.values()].filter(edge =>
        nodes.has(edge.source.nodeId) && nodes.has(edge.target.nodeId)),
      views: { canvas: { kind: 'canvas-graph', roots: [...nodes.keys()] } },
    };
  }
  return { add, link, finish };
}

function approvalPending(card, column) {
  return card.metadata?.awaitingHuman || card.lifecycle === 'awaiting_human'
    || card.metadata?.escalation?.status === 'open' || column?.automation?.action === 'await_human';
}

function addOperations(graph, operations, shown, options) {
  let { scope, collapsed, target, label } = options;
  for (let item of operations) {
    let leaseId = item.leaseId || item.id;
    let refs = shown.get(item.taskId);
    let own = refs?.projectId || item.projectId || item.project;
    if (!leaseId || !scope(own) || (collapsed && target.lease !== leaseId)) continue;
    let node = `lease:${leaseId}`;
    let start = item.grantedAt || item.requestedAt;
    graph.add(node, 'operation', key(item.profile) || label('operation'), {
      ...refs, projectId: own, leaseId, taskId: item.taskId, startedAt: start, updatedAt: start,
      role: key(item.agentId), pid: item.process?.rootPid, status: key(item.state),
      wait: key(item.wait?.reason || item.wait?.dimension),
      cpu: item.usage?.peakCpuPct, ram: item.usage?.peakRssMb,
    });
    if (refs) graph.link(`task:${item.taskId}`, node, 'operation');
    else if (own) graph.link(`project:${own}`, node, 'operation');
    for (let blocker of list(item.wait?.blockedBy)) {
      if (blocker.leaseId) graph.link(`lease:${blocker.leaseId}`, node, 'dependency');
    }
    for (let consumer of list(item.consumers)) {
      if (consumer.taskId) graph.link(`task:${consumer.taskId}`, node, 'operation');
    }
  }
}

/**
 * @param {Record<string, any>} state
 * @param {Record<string, any>} [options]
 * @returns {{version: string, nodes: Record<string, any>[], edges: Record<string, any>[], views: Record<string, any>}}
 */
export function liveOrchestration(state, options = {}) {
  let { label = value => value, projectId, collapsed, activeOnly, target = {}, host, monitor } = options;
  let graph = graphBuilder(label);
  let { add, link, finish } = graph;
  let cards = byId(state.workflowCards);
  let runs = byId(state.workflowRuns);
  let chats = byId(state.chats);
  let projects = byId(state.projects);
  let tasks = byId(state.tasks);
  let orchestrators = byId(state.projectOrchestrators);
  let main = state.orchestrationMain;
  let scope = id => !projectId || id === projectId;
  let lookups = { cards, chats, projects: Object.entries(projects).map(([id, data]) => ({ ...data, id })) };
  let runByTask = uniqueIndex(Object.entries(runs).flatMap(([id, run]) =>
    list(run.taskIds).map(task => [task, id])));
  let cardByTask = uniqueIndex(Object.entries(cards).flatMap(([id, card]) =>
    list(card.entityRefs?.taskIds).map(task => [task, id])));
  let chatOwners = new Map();
  let selectedRuns = new Set();
  let selectedCards = new Set();
  let waiting = new Map();
  let operations = [...list(host?.waiting), ...list(host?.leases)];
  let leasedTasks = new Set(operations.map(item => item.taskId));
  let columnOf = card => list(state.workflowBoards?.[card.boardId]?.columns)
    .find(column => column.id === card.columnId);

  if (!projectId) {
    add('main', 'main', label('intake'), {
      chatId: main?.chatId, role: 'MAIN', stage: label('accept'), model: key(chats[main?.chatId]?.model),
    });
    if (main?.chatId) chatOwners.set(main.chatId, 'main');
  }
  for (let [id, project] of Object.entries(projects)) {
    if (!scope(id)) continue;
    add(`project:${id}`, 'project', project.name || id, { projectId: id, workspace: project.path });
  }
  for (let [id, owner] of Object.entries(orchestrators)) {
    let own = recordProjectId(owner, lookups);
    if (!scope(own)) continue;
    let node = `orchestrator:${id}`;
    add(node, 'orchestrator', owner.agent || label('orchestrator'), {
      projectId: own, chatId: owner.chatId, role: key(owner.agent), workspace: owner.cwd,
      model: key(chats[owner.chatId]?.model),
    });
    if (owner.chatId) chatOwners.set(owner.chatId, node);
    if (own) link(`project:${own}`, node, 'orchestrator');
  }
  for (let inbox of Object.values(byId(state.orchestratorInboxes))) {
    for (let cardId of list(inbox.waiting?.waitingFor)) {
      waiting.set(cardId, key(inbox.waiting.reason) || label('waiting'));
    }
  }
  for (let [id, card] of Object.entries(cards)) {
    let column = columnOf(card);
    let openMain = card.metadata?.mainRequest && column?.automation?.action !== 'close'
      && card.lifecycle !== 'completed';
    if (approvalPending(card, column) || waiting.has(id) || ACTIVE.has(card.lifecycle) || openMain) {
      selectedCards.add(id);
    }
  }
  for (let [id, run] of Object.entries(runs)) {
    if (ACTIVE.has(run.status)) selectedRuns.add(id);
  }

  let ordered = Object.entries(tasks).sort(([, a], [, b]) => activity(b) - activity(a));
  let recent = 0;
  let shown = new Map();
  for (let [id, task] of ordered) {
    let runId = task.workflowRunId || task.workflow?.runId || runByTask.get(id);
    let run = runs[runId];
    let cardId = task.workflowCardId || task.workflow?.cardId || run?.cardId || cardByTask.get(id);
    let own = recordProjectId(task, lookups) || cards[cardId]?.projectId || run?.routing?.projectId;
    if (!scope(own)) continue;
    let chat = chats[task.chatId];
    let metadata = roleFields(task, chat, run);
    let focused = target.task === id || (target.agent && metadata.role === target.agent);
    let current = focused || ACTIVE.has(task.status) || leasedTasks.has(id);
    if (!current && (activeOnly || recent++ >= RECENT_TASKS)) continue;
    if (cardId) selectedCards.add(cardId);
    if (runId) selectedRuns.add(runId);
    let refs = { taskId: id, chatId: task.chatId, projectId: own, cardId, runId };
    shown.set(id, refs);
    let node = `task:${id}`;
    let consultation = task.kind === 'consultation' || chat?.consultationScope;
    let relationship = consultation ? 'consultation' : 'delegation';
    add(node, 'agent', metadata.role || label('agent'), { ...metadata, ...refs });
    if (task.parentId) link(`task:${task.parentId}`, node, relationship);
    let owner = chatOwners.get(chat?.parentChatId);
    if (owner) link(owner, node, relationship);
    if (chatOwners.has(task.chatId)) link(chatOwners.get(task.chatId), node, 'session');
    if (run) link(`run:${runId}`, node, 'task');
    else if (cardId) link(`card:${cardId}`, node, 'task');
    else if (own) link(`project:${own}`, node, 'task');
  }

  for (let runId of selectedRuns) {
    let run = runs[runId];
    if (!run) continue;
    let chatId = run.sessionChatId || run.chatId;
    let own = cards[run.cardId]?.projectId || run.routing?.projectId || chats[chatId]?.projectId;
    if (!scope(own)) continue;
    let stage = key(run.roleRouting?.stage || run.routing?.stage);
    let node = `run:${runId}`;
    add(node, 'run', stage || label('run'), {
      ...roleFields(run, chats[chatId], run), runId, cardId: run.cardId, projectId: own, chatId, stage,
    });
    if (run.cardId) {
      selectedCards.add(run.cardId);
      link(`card:${run.cardId}`, node, 'run');
    }
    let owner = run.projectOrchestrator;
    if (owner) link(owner === 'main' ? 'main' : `orchestrator:${owner}`, node, 'orchestrator');
  }

  for (let cardId of selectedCards) {
    let card = cards[cardId];
    if (!card || !scope(card.projectId)) continue;
    let node = `card:${cardId}`;
    let meta = card.metadata;
    let column = columnOf(card);
    let approval = approvalPending(card, column);
    let closed = column?.automation?.action === 'close' || card.lifecycle === 'completed';
    let refs = { cardId, projectId: card.projectId, chatId: card.entityRefs?.chatId };
    add(node, 'card', card.title || cardId, {
      ...refs, stage: key(card.columnId), status: closed ? 'closed' : key(card.lifecycle),
      workspace: meta?.worktree?.path || card.cwd, resources: key(card.resourceGroup),
      updatedAt: card.updatedAt, wait: approval ? label('approval') : waiting.get(cardId),
    });
    if (card.projectId) link(`project:${card.projectId}`, node, 'card');
    if (card.parentCardId) {
      selectedCards.add(card.parentCardId);
      link(`card:${card.parentCardId}`, node, 'delegation');
    } else if (meta?.mainRequest && !card.projectId) {
      link('main', node, 'triage');
      if (hasMainReturn(meta)) link(node, 'main', 'handoff');
    }
    if (approval) {
      add(`approval:${cardId}`, 'approval', label('approval'), {
        ...refs, status: key(meta?.awaitingHuman?.stage || card.columnId),
      });
      link(node, `approval:${cardId}`, 'approval');
    }
    for (let dependency of list(card.dependsOn)) {
      let id = dependency?.cardId || dependency;
      selectedCards.add(id);
      link(`card:${id}`, node, 'dependency');
    }
    for (let result of list(meta?.returns)) {
      let source = result.payload?.fromCardId;
      if (source) link(`card:${source}`, node, 'handoff');
      if (result.runId) link(`run:${result.runId}`, node, 'handoff');
      if (result.taskId) link(`task:${result.taskId}`, node, 'handoff');
    }
  }
  if (!collapsed) {
    let count = new Map();
    for (let tool of currentTools(tasks, monitor)) {
      let refs = shown.get(tool.taskId);
      if (!refs || count.get(tool.taskId) >= TOOLS_PER_TASK) continue;
      count.set(tool.taskId, (count.get(tool.taskId) || 0) + 1);
      let kind = toolKind(tool.name);
      add(tool.id, kind, tool.name, { ...refs, updatedAt: tool.updatedAt, status: tool.status });
      link(`task:${tool.taskId}`, tool.id, kind);
    }
  }
  addOperations(graph, operations, shown, { scope, collapsed, target, label });
  return finish();
}
