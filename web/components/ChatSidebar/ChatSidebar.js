import { ChatSidebarShell, DEFAULT_NAV_WIDTH, clampChatSidebarWidth } from 'symbiote-ui/ui/chat';
import { getRoute, parseQuery, updateParams } from 'symbiote-ui/layout';
import { state as dashState, events as dashEvents, emit as dashEmit } from '../../dashboard-state.js';
import { panelShowsProject } from '../../common/workspace-scope.js';
import { portalCycle } from '../../services/portal-client.js';
import { stateSync } from '../../state-sync.js';
import { persistUiValue, readUiValue } from '../../common/ui-state.js';
import { buildChatNavTree, mergeSyncedChats, selectDefaultChat } from './chat-tree.js';
import { deleteChatAfterConfirm } from './chat-delete.js';
import { tPortal } from '../../common/localization.js';
import '../../common/chat-control-locales.js';

const STORAGE_COLLAPSED_PATH = 'ui/preferences/chatNavCollapsed';
const STORAGE_COLLAPSED_KEY = 'pg-chat-sidebar-collapsed';
const STORAGE_WIDTH_PATH = 'ui/preferences/chatNavWidth';
const STORAGE_WIDTH_KEY = 'pg-chat-sidebar-width';

export class ChatSidebar extends ChatSidebarShell {
  _teardown = new AbortController();
  /** @type {Set<string> | undefined} */
  _expandedGroupIds;

  initCallback() {
    this.$.navWidth = clampChatSidebarWidth(Number(readUiValue(STORAGE_WIDTH_PATH, STORAGE_WIDTH_KEY, DEFAULT_NAV_WIDTH)) || DEFAULT_NAV_WIDTH);
    this.$.navCollapsed = readUiValue(STORAGE_COLLAPSED_PATH, STORAGE_COLLAPSED_KEY, false) === true;
    this.$.onNewChat = () => this._createChat();
    this.$.collapseNavLabel = tPortal('chat.collapseList');
    this.$.expandNavLabel = tPortal('chat.expandList');

    super.initCallback();

    this.addEventListener('chat-sidebar-select', /** @param {CustomEvent} event */ (event) => {
      this._selectChat(event.detail?.id);
    });
    this.addEventListener('chat-sidebar-delete', /** @param {CustomEvent} event */ (event) => {
      this._deleteChat(event.detail?.id);
    });
    this.addEventListener('chat-sidebar-toggle', /** @param {CustomEvent} event */ (event) => {
      this._handleGroupToggle(event.detail?.id, Boolean(event.detail?.expanded));
    });
    this.addEventListener('chat-sidebar-collapse-change', /** @param {CustomEvent} event */ (event) => {
      if (!event.detail?.auto && !this.hasAttribute('resizing') && !this._syncingNav) {
        persistUiValue(STORAGE_COLLAPSED_PATH, Boolean(event.detail?.collapsed), STORAGE_COLLAPSED_KEY);
      }
      this._renderNavItems();
    });
    this.addEventListener('chat-sidebar-resize-end', /** @param {CustomEvent} event */ (event) => {
      if (event.detail?.collapseChanged) {
        persistUiValue(STORAGE_COLLAPSED_PATH, Boolean(event.detail.collapsed), STORAGE_COLLAPSED_KEY);
      }
      if (event.detail?.widthChanged && !this.$.navCollapsed) {
        persistUiValue(STORAGE_WIDTH_PATH, clampChatSidebarWidth(event.detail?.width || DEFAULT_NAV_WIDTH), STORAGE_WIDTH_KEY);
      }
    });

    if (dashState.chats?.length) {
      this._renderNavItems();
    }
    this._fetchChats();
    let { signal } = this._teardown;
    dashEvents.addEventListener('chats-updated', /** @param {CustomEvent} event */ (event) => {
      if (event.detail?.hydrated) {
        this._ensureRouteActiveChat();
        this._renderNavItems();
        return;
      }
      this._fetchChats();
    }, { signal });
    dashEvents.addEventListener('active-project-changed', () => {
      this._ensureRouteActiveChat();
      this._renderNavItems();
    }, { signal });
    dashEvents.addEventListener('active-chat-changed', () => this._renderNavItems(), { signal });

    this._unsubUi = stateSync.on('ui', (ui) => {
      if (this.hasAttribute('resizing')) return;
      let collapsed = ui?.preferences?.chatNavCollapsed;
      if (collapsed !== undefined && collapsed !== this.$.navCollapsed) {
        this._syncingNav = true;
        try {
          this.setCollapsed(Boolean(collapsed));
        } finally {
          this._syncingNav = false;
        }
      }
      let width = ui?.preferences?.chatNavWidth;
      if (width !== undefined) {
        let nextWidth = clampChatSidebarWidth(Number(width) || DEFAULT_NAV_WIDTH);
        if (nextWidth !== this.$.navWidth) this.setWidth(nextWidth);
      }
    });

    // PortalClient already projects inbox, aliases and chat metadata in a single list.
    if (portalCycle) return;
    this._unsubInbox = stateSync.on('orchestratorInboxes', () => {
      clearTimeout(this._inboxRefresh);
      this._inboxRefresh = setTimeout(() => this._fetchChats(), 120);
    });
    this._unsubChats = stateSync.on('chats', (chatsObj) => {
      if (!chatsObj) return;
      dashState.chats = mergeSyncedChats(dashState.chats, chatsObj);
      this._ensureRouteActiveChat();
      this._renderNavItems();
    });
  }

  // A layout move disconnects and reconnects the sidebar without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    super.destroyCallback();
    this._teardown.abort();
    clearTimeout(this._inboxRefresh);
    this._unsubInbox?.();
    this._unsubChats?.();
    this._unsubUi?.();
  }

  async _createChat() {
    let adapter = dashState.globalCli?.defaultAdapter || 'pool';
    let projectId = dashState.activeProjectId || null;
    let projectName = null;

    if (projectId) {
      let project = (dashState.projectHistory || []).find((item) => item.id === projectId);
      projectName = project?.name;
    }

    let name = projectName ? `${projectName} — Chat` : 'New Chat';

    try {
      let res = await fetch('/api/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, name, adapter }),
      });
      let data = await res.json();
      if (data.ok) {
        dashState.activeChatId = data.id;
        updateParams({ chat: data.id });
        dashEmit('active-chat-changed', { id: data.id });
        await this._fetchChats();
      }
    } catch (err) {
      console.error('[ChatSidebar] create chat error:', err);
    }
  }

  async _fetchChats() {
    if (portalCycle) {
      this._ensureRouteActiveChat();
      this._renderNavItems();
      return;
    }
    try {
      let res = await fetch('/api/chats');
      let data = await res.json();
      let rows = data.chats ?? [];
      dashState.chats = mergeSyncedChats(dashState.chats, Object.fromEntries(rows.map(row => [row.id, row])));
      this._ensureRouteActiveChat();
      this._renderNavItems();
    } catch (err) {
      console.error('[ChatSidebar] fetch chats error:', err);
    }
  }

  async _deleteChat(chatId) {
    let chat = (dashState.chats || []).find((item) => item.id === chatId);
    if (await deleteChatAfterConfirm({ id: chatId, name: chat?.name })) this._fetchChats();
  }

  // A hidden workspace has zero width. Treating that as a narrow window discards
  // every row and forces WebKit to measure the whole tree again on activation.
  _syncCollapseForAvailableWidth() {
    if (this.closest('pg-workspace[hidden]')) return;
    super._syncCollapseForAvailableWidth();
  }

  _ensureRouteActiveChat() {
    if (!panelShowsProject(this, dashState.activeProjectId)) return;
    let route = getRoute();
    let params = parseQuery(route.query || '');
    let projectId = dashState.activeProjectId || params.project || null;
    if (params.chat) {
      this._activeGroupId = null;
      if (dashState.activeChatId !== params.chat) {
        dashState.activeChatId = params.chat;
        dashEmit('active-chat-changed', { id: params.chat, fromRoute: true });
      }
      return;
    }
    if (dashState.activeChatId) {
      let activeChat = (dashState.chats || []).find((item) => item.id === dashState.activeChatId);
      let scopeMatches = Boolean(
        activeChat && !activeChat.archivedAt
        && (!projectId ? !activeChat.projectId : activeChat?.projectId === projectId)
      );
      if (scopeMatches) return;
    }
    let chats = (dashState.chats || []).filter((chat) => (
      !projectId || chat.projectId === projectId
    ));
    let chat = selectDefaultChat(chats, projectId);
    // Without a global chat the Home default is a project chat, which the scope check above rejects. It is already
    // announced: a second event would re-enter this method from its own listeners without end.
    if (chat?.id && chat.id === dashState.activeChatId) return;
    if (!chat?.id) {
      dashState.activeChatId = null;
      if (!projectId && !this._ensuringMain) this._ensureMainChat();
      return;
    }
    dashState.activeChatId = chat.id;
    if (route.panel === 'agent-chat') updateParams({ chat: chat.id });
    dashEmit('active-chat-changed', { id: chat.id, fromRouteDefault: true });
  }

  async _ensureMainChat() {
    this._ensuringMain = true;
    try {
      let res = await fetch('/api/workflow-board/main', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) return;
      let data = await res.json();
      if (data?.chatId) await this._fetchChats();
    } catch {
      // Main coordinator creation is best-effort if the board service is unavailable.
    } finally {
      this._ensuringMain = false;
    }
  }

  _handleGroupToggle(id, expanded) {
    if (!/^(project|task|archive)-group:/.test(id)) return;
    this._expandedGroupIds ??= new Set();
    if (expanded) {
      this._expandedGroupIds.add(id);
      this._activeGroupId = id;
    } else {
      this._expandedGroupIds.delete(id);
      if (this._activeGroupId === id) this._activeGroupId = null;
    }
    this._renderNavItems();
  }

  _selectChat(chatId) {
    if (!chatId) return;
    this._activeGroupId = null;
    if (dashState.activeChatId !== chatId) dashState.activeChatId = chatId;
    updateParams({ chat: chatId });
    dashEmit('active-chat-changed', { id: chatId });
  }

  _navSignature = '';

  _renderNavItems() {
    if (!panelShowsProject(this, dashState.activeProjectId)) return;
    this._ensureRouteActiveChat();
    this.setGroupDividers(!dashState.activeProjectId);
    // The collapsed sidebar has zero width — none of the chat items render. Building the (recursive,
    // potentially thousands-strong) tree for a panel that shows nothing is pure waste, so skip it
    // entirely while collapsed; the collapse-change listener rebuilds the full tree on expand and the
    // active-chat highlight comes back with it.
    if (this.$.navCollapsed) {
      this._navSignature = '';
      this.setChats([]);
      return;
    }
    let items = buildChatNavTree({
      chats: dashState.chats || [],
      projectId: dashState.activeProjectId,
      projectHistory: dashState.projectHistory || [],
      activeChatId: dashState.activeChatId,
      activeGroupId: this._activeGroupId || null,
      expandedGroupIds: this._expandedGroupIds || new Set(),
    });
    // Compare only the row presentation. Chat messages and runtime metadata
    // can change independently and are never serialized here.
    let signature = JSON.stringify(items, [
      'id', 'name', 'cleanName', 'icon', 'agentColor', 'adapter', 'metaLabel', 'isGroup',
      'isActive', 'isExpanded', 'statusKind', 'statusIcon', 'statusTitle', 'subChats',
    ]);
    if (signature === this._navSignature) return;
    this.setChats(items);
    this._navSignature = signature;
  }
}

ChatSidebar.template = ChatSidebarShell.template;
ChatSidebar.reg('chat-sidebar');
