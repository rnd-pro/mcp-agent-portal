import { ChatSidebarShell, DEFAULT_NAV_WIDTH, clampChatSidebarWidth } from 'symbiote-ui/ui/chat';
import { getRoute, parseQuery, updateParams } from 'symbiote-ui/layout';
import { state as dashState, events as dashEvents, emit as dashEmit } from '../../dashboard-state.js';
import { stateSync } from '../../state-sync.js';
import { persistUiValue, readUiValue } from '../../common/ui-state.js';
import { buildChatNavTree } from './chat-tree.js';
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
      if (!event.detail?.auto) {
        persistUiValue(STORAGE_COLLAPSED_PATH, Boolean(event.detail?.collapsed), STORAGE_COLLAPSED_KEY);
      }
      this._renderNavItems();
    });
    this.addEventListener('chat-sidebar-width-change', /** @param {CustomEvent} event */ (event) => {
      if (!this.$.navCollapsed) {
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
      let collapsed = ui?.preferences?.chatNavCollapsed;
      if (collapsed !== undefined && collapsed !== this.$.navCollapsed) {
        this.setCollapsed(Boolean(collapsed));
      }
      let width = ui?.preferences?.chatNavWidth;
      if (width !== undefined) {
        let nextWidth = clampChatSidebarWidth(Number(width) || DEFAULT_NAV_WIDTH);
        if (nextWidth !== this.$.navWidth) this.setWidth(nextWidth);
      }
    });

    this._unsubChats = stateSync.on('chats', (chatsObj) => {
      if (!chatsObj) return;
      dashState.chats = this._mergeSyncedChats(chatsObj);
      this._ensureRouteActiveChat();
      this._renderNavItems();
    });
  }

  // A layout move disconnects and reconnects the sidebar without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    super.destroyCallback();
    this._teardown.abort();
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
    try {
      let res = await fetch('/api/chats');
      let data = await res.json();
      dashState.chats = data.chats || [];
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

  _mergeSyncedChats(chatsObj) {
    let incoming = new Map(Object.entries(chatsObj).map(([id, chat]) => [id, { id, ...chat }]));
    let existing = [];
    for (let chat of dashState.chats || []) {
      if (!incoming.has(chat.id)) continue;
      existing.push(incoming.get(chat.id));
      incoming.delete(chat.id);
    }
    let added = [...incoming.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return [...existing, ...added];
  }

  _ensureRouteActiveChat() {
    let route = getRoute();
    let params = parseQuery(route.query || '');
    if (route.panel !== 'agent-chat') return;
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
      if (!projectId || activeChat?.projectId === projectId) return;
      dashState.activeChatId = null;
    }
    let chats = (dashState.chats || []).filter((chat) => (
      !projectId || chat.projectId === projectId
    ));
    let chat = chats.find((item) => !item.parentChatId) || chats[0];
    if (!chat?.id) return;
    dashState.activeChatId = chat.id;
    updateParams({ chat: chat.id });
    dashEmit('active-chat-changed', { id: chat.id, fromRouteDefault: true });
  }

  _handleGroupToggle(id, expanded) {
    if (!id?.startsWith('project-group:')) return;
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

  _renderNavItems() {
    this._ensureRouteActiveChat();
    this.setGroupDividers(!dashState.activeProjectId);
    // The collapsed sidebar has zero width — none of the chat items render. Building the (recursive,
    // potentially thousands-strong) tree for a panel that shows nothing is pure waste, so skip it
    // entirely while collapsed; the collapse-change listener rebuilds the full tree on expand and the
    // active-chat highlight comes back with it.
    if (this.$.navCollapsed) {
      this.setChats([]);
      return;
    }
    this.setChats(buildChatNavTree({
      chats: dashState.chats || [],
      projectId: dashState.activeProjectId,
      projectHistory: dashState.projectHistory || [],
      activeChatId: dashState.activeChatId,
      activeGroupId: this._activeGroupId || null,
      expandedGroupIds: this._expandedGroupIds || new Set(),
    }));
  }
}

ChatSidebar.template = ChatSidebarShell.template;
ChatSidebar.reg('chat-sidebar');
