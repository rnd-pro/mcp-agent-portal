import { tPortal } from '../../common/localization.js';

function getCleanName(name) {
  return (name || '').replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}]\s*/u, '').trim();
}

function getStatusMeta(chat) {
  if (chat.agentState === 'paused') return { statusKind: 'paused', statusIcon: 'pause', statusTitle: 'Paused' };
  if (chat.agentState === 'needs_decision') {
    return { statusKind: 'decision', statusIcon: 'help', statusTitle: chat.agentStateReason || 'Needs decision' };
  }
  if (chat.agentState === 'waiting') {
    return { statusKind: 'waiting', statusIcon: 'schedule', statusTitle: chat.agentStateReason || 'Waiting' };
  }
  if (chat.pendingTaskId) {
    return { statusKind: 'running', statusIcon: 'hourglass_empty', statusTitle: tPortal('text.runningTask') };
  }
  if (chat.lastTaskStatus === 'done') {
    return { statusKind: 'done', statusIcon: 'check_circle', statusTitle: tPortal('text.completed') };
  }
  if (chat.lastTaskStatus === 'error') {
    return { statusKind: 'error', statusIcon: 'error', statusTitle: tPortal('text.error') };
  }
  return { statusKind: '', statusIcon: '', statusTitle: '' };
}

function getProjectMeta(projectId, projectHistory) {
  let project = (projectHistory || []).find((item) => item.id === projectId);
  return {
    id: projectId || 'global',
    name: project?.name || (projectId ? getCleanName(projectId) : tPortal('text.general')),
    color: project?.color || '',
  };
}

function hasActiveOrPending(chat, activeChatId) {
  return chat.id === activeChatId
    || Boolean(chat.pendingTaskId)
    || (chat.subChats || []).some((child) => hasActiveOrPending(child, activeChatId));
}

function getChatMetaLabel(chat) {
  if (chat.origin === 'mcp') return 'MCP';
  if (chat.parentChatId) return 'Agent';
  return '';
}

function getChatDisplayName(chat, projectHistory) {
  let name = getCleanName(chat.name);
  if (chat.isMain) {
    if (name === 'MAIN') return tPortal('workflow.enum.main');
    if (['MAIN: all projects', 'Workspace Coordinator: all projects'].includes(name)) {
      return `${tPortal('workflow.enum.main')}: ${tPortal('workspace.allProjects')}`;
    }
    return name;
  }
  if (chat.agent !== 'orchestrator' || !chat.projectId) return name;
  let projectName = projectHistory.find(project => project.id === chat.projectId)?.name || chat.projectId;
  let generatedNames = [
    `Orchestrator: ${projectName}`,
    `Project Orchestrator: ${projectName}`,
    `Project orchestrator: ${projectName}`,
  ];
  if (generatedNames.includes(name)) {
    return `${tPortal('inspector.orchestrator')}: ${projectName}`;
  }
  return name;
}

function toChatTreeItem(chat, children, activeChatId, defaultIcon, projectHistory) {
  let cleanName = getChatDisplayName(chat, projectHistory);
  return {
    ...chat,
    cleanName,
    icon: chat.agentIcon || defaultIcon,
    agentColor: chat.agentColor || '',
    ...getStatusMeta(chat),
    adapter: '',
    metaLabel: getChatMetaLabel(chat),
    isActive: chat.id === activeChatId,
    isExpanded: chat.id === activeChatId
      || children.some((child) => hasActiveOrPending(child, activeChatId)),
    subChats: children,
  };
}

const RECENT_WINDOW_MS = 24 * 60 * 60_000;

// Archived chats leave the live tree: within 24 hours of archiving they are listed under Recent, later
// under Archive. Archiving hides a chat; its history stays available.
function archiveGroup(id, name, icon, chats, activeChatId, expandedGroupIds, projectHistory) {
  return {
    id: `archive-group:${id}`,
    cleanName: name,
    name,
    icon,
    agentColor: '',
    adapter: '',
    metaLabel: String(chats.length),
    isGroup: true,
    isExpanded: expandedGroupIds.has(`archive-group:${id}`) || chats.some((chat) => chat.id === activeChatId),
    isActive: false,
    subChats: chats.map(chat => (
      toChatTreeItem(chat, [], activeChatId, 'subdirectory_arrow_right', projectHistory)
    )),
  };
}

/**
 * Choose the default chat when no explicit `?chat=` query is selected:
 * - Home (`!projectId`): live MAIN coordinator chat (`isMain`), then first live global root chat, then any live root chat.
 * - Project (`projectId`): project's live root orchestrator chat, then first live root chat of that project.
 * @param {Array<Record<string, any>>} chats
 * @param {string|null} [projectId]
 * @returns {Record<string, any>|null}
 */
export function selectDefaultChat(chats = [], projectId = null) {
  let live = (chats || []).filter((chat) => chat?.id && !chat.archivedAt);
  if (!projectId) {
    let main = live.find((chat) => chat.isMain);
    if (main) return main;
    return live.find((chat) => !chat.parentChatId && !chat.projectId)
      || live.find((chat) => !chat.parentChatId)
      || live[0]
      || null;
  }
  let scoped = live.filter((chat) => chat.projectId === projectId);
  let orchestrator = scoped.find((chat) => !chat.parentChatId && chat.agent === 'orchestrator');
  if (orchestrator) return orchestrator;
  return scoped.find((chat) => !chat.parentChatId) || scoped[0] || null;
}

export function buildChatNavTree({
  chats = [],
  projectId = null,
  projectHistory = [],
  activeChatId = null,
  activeGroupId = null,
  expandedGroupIds = new Set(),
  now = Date.now(),
} = {}) {
  let archivedChats = chats.filter((chat) => chat.archivedAt);
  let main = chats.find(chat => chat.isMain && !chat.archivedAt);
  let liveChats = chats.filter((chat) => !chat.archivedAt && !chat.isMain);
  let scopedChats = projectId
    ? liveChats.filter((chat) => chat.projectId === projectId)
    : [...liveChats];
  let chatIds = new Set(scopedChats.map((chat) => chat.id));
  let childMap = new Map();
  let rootChats = [];

  for (let chat of scopedChats) {
    if (chat.workItemKey && chat.parentChatId && !chatIds.has(chat.parentChatId)) continue;
    if (chat.parentChatId && chatIds.has(chat.parentChatId)) {
      if (!childMap.has(chat.parentChatId)) childMap.set(chat.parentChatId, []);
      childMap.get(chat.parentChatId).push(chat);
    } else {
      rootChats.push(chat);
    }
  }

  let buildItem = (chat, defaultIcon = 'chat') => {
    let built = (childMap.get(chat.id) || []).map((child) => (
      buildItem(child, 'subdirectory_arrow_right')
    ));
    // The participants of one task (executor, consultant, auditor) sit together under the task.
    let children = [];
    let tasks = new Map();
    for (let child of built) {
      if (!child.workItemKey || child.workItemKey === chat.workItemKey) {
        children.push(child);
        continue;
      }
      if (!tasks.has(child.workItemKey)) {
        let title = child.taskTitle || getCleanName(child.name).replace(/^Workflow:\s*/, '') || child.workItemKey;
        let group = {
          id: `task-group:${chat.id}:${child.workItemKey}`,
          cleanName: title,
          name: title,
          icon: 'task_alt',
          agentColor: '',
          adapter: '',
          metaLabel: `#${String(child.workItemKey).slice(0, 8)}`,
          isGroup: true,
          isActive: false,
          isExpanded: false,
          subChats: [],
        };
        tasks.set(child.workItemKey, group);
        children.push(group);
      }
      tasks.get(child.workItemKey).subChats.push(child);
    }
    for (let group of tasks.values()) {
      group.isExpanded = expandedGroupIds.has(group.id) || group.subChats.some((child) => hasActiveOrPending(child, activeChatId));
    }
    return toChatTreeItem(chat, children, activeChatId, defaultIcon, projectHistory);
  };

  let processedChats = rootChats.map((chat) => buildItem(chat));

  if (!projectId) {
    let projectGroups = new Map();
    for (let chat of processedChats) {
      let meta = getProjectMeta(chat.projectId, projectHistory);
      if (!projectGroups.has(meta.id)) {
        projectGroups.set(meta.id, {
          id: `project-group:${meta.id}`,
          cleanName: meta.name,
          name: meta.name,
          icon: 'folder',
          agentColor: meta.color,
          adapter: '',
          metaLabel: '',
          isGroup: true,
          isExpanded: false,
          isActive: false,
          subChats: [],
        });
      }
      projectGroups.get(meta.id).subChats.push(chat);
    }
    processedChats = [...projectGroups.values()].map((group) => {
      let isExpanded = expandedGroupIds.has(group.id) || group.subChats.some((chat) => hasActiveOrPending(chat, activeChatId));
      return {
        ...group,
        isActive: group.id === activeGroupId,
        isExpanded,
      };
    });
  }

  if (main && !projectId) {
    processedChats.unshift(toChatTreeItem(main, [], activeChatId, 'hub', projectHistory));
  }
  let scopedArchived = projectId ? archivedChats.filter((chat) => chat.projectId === projectId) : archivedChats;
  let recent = scopedArchived.filter((chat) => now - chat.archivedAt < RECENT_WINDOW_MS);
  let older = scopedArchived.filter((chat) => now - chat.archivedAt >= RECENT_WINDOW_MS);
  if (recent.length) {
    processedChats.push(archiveGroup(
      'recent', tPortal('text.recent'), 'history', recent, activeChatId, expandedGroupIds, projectHistory,
    ));
  }
  if (older.length) {
    processedChats.push(archiveGroup(
      'archive', tPortal('text.archive'), 'inventory_2', older,
      activeChatId, expandedGroupIds, projectHistory,
    ));
  }
  return processedChats;
}

/**
 * @param {object[]} current
 * @param {Record<string, object>} updates
 * @returns {object[]}
 */
export function mergeSyncedChats(current, updates) {
  let incoming = new Map(Object.entries(updates).map(([id, chat]) => [id, { id, ...chat }]));
  let existing = [];
  for (let chat of current ?? []) {
    if (!incoming.has(chat.id)) continue;
    existing.push({ ...chat, ...incoming.get(chat.id) });
    incoming.delete(chat.id);
  }
  let added = [...incoming.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return [...existing, ...added];
}
