import { Symbiote } from '@symbiotejs/symbiote';
import template from './ToolExplorer.tpl.js';
import cssLocal from './ToolExplorer.css.js';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/list';
import './ToolServerItem.js';
import './ToolCard.js';
import { tPortal } from '../../common/localization.js';
import { postJson, isAbortError } from '../../common/http.js';
import { createLatest } from '../../common/request-scope.js';

class ToolExplorer extends Symbiote {
  init$ = {
    selectedServerName: '',
    hasSelectedServer: false,
    servers: [],
    tools: [],
    serversEmptyText: tPortal('text.loadingDots'),
    mainEmptyText: tPortal('toolExplorer.selectServer'),
    toolsEmptyText: '',
    onServerSelect: (e) => {
      let serverName = e.detail?.name
        || e.detail?.item?.name
        || e.currentTarget?.getRootNode?.().host?.$.name;
      if (serverName) this.selectServer(serverName);
    },
  };

  _toolRequests = createLatest();

  initCallback() {
    this.addEventListener('tool-server-item-select', this.$.onServerSelect);
    this.loadServers();
  }

  destroyCallback() {
    this._toolRequests.dispose();
  }

  async loadServers() {
    try {
      let res = await fetch('/api/instances');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let servers = await res.json();
      
      let runningServers = servers.filter(s => s.pid);
      
      if (!runningServers.length) {
        this.$.servers = [];
        this.$.serversEmptyText = tPortal('toolExplorer.noRunningServers');
        return;
      }
      
      this.$.serversEmptyText = '';
      this._renderServers(runningServers);
    } catch (err) {
      console.error('[ERROR] [tool-explorer] Failed to load servers:', err);
      this.$.servers = [];
      this.$.serversEmptyText = tPortal('toolExplorer.serversFailed', { message: err.message });
    }
  }

  _renderServers(servers) {
    this.$.servers = servers.map((server) => {
      let toolCount = server.toolCount ?? server.tool_count ?? server.tools?.length;
      let hasToolCount = toolCount !== undefined && toolCount !== null && toolCount !== '';
      return {
        name: server.name,
        toolCountText: hasToolCount ? tPortal('toolExplorer.toolCount', { count: toolCount }) : '',
        isActive: this.$.selectedServerName === server.name,
      };
    });
  }

  async selectServer(name) {
    this.$.selectedServerName = name;
    this.$.hasSelectedServer = true;
    this.$.servers = this.$.servers.map((server) => ({
      ...server,
      isActive: server.name === name,
    }));
    this.$.tools = [];
    this.$.toolsEmptyText = tPortal('text.loadingTools');
    // The last selected server wins: a slower answer for a server selected before never fills this one's list.
    let ticket = this._toolRequests.begin({
      project: 'global',
      tab: 'tools',
      panel: 'tool-explorer',
      operation: 'tools-list',
    });

    try {
      let result = await postJson('/api/mcp-call', {
        serverName: name,
        method: 'tools/list',
      }, {
        signal: ticket.signal,
      });
      if (!ticket.isCurrent()) return;
      this._renderTools(result.tools || []);
    } catch (err) {
      if (!ticket.isCurrent() || isAbortError(err)) return;
      this.$.tools = [];
      this.$.toolsEmptyText = tPortal('toolExplorer.toolsFailed', { message: err.message });
    }
  }

  _renderTools(tools) {
    if (!tools.length) {
      this.$.tools = [];
      this.$.toolsEmptyText = tPortal('toolExplorer.noTools');
      return;
    }
    
    this.$.toolsEmptyText = '';
    this.$.tools = tools.map((tool) => ({
      name: tool.name,
      description: tool.description || tPortal('text.noDescriptionProvided'),
      schemaJson: JSON.stringify(tool.inputSchema || {}, null, 2),
    }));
  }
}

ToolExplorer.template = template;
ToolExplorer.rootStyles = cssShared + cssLocal;
ToolExplorer.reg('pg-tool-explorer');

export { ToolExplorer };
export default ToolExplorer;
