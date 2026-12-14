import { tPortal } from '../../common/localization.js';

export default `
  <sn-tree-panel
    ref="panel"
    aria-label="${tPortal('skillEditor.agentPortalFiles')}"
    filter-placeholder="${tPortal('text.filterAgentPortal')}"
    placeholder="${tPortal('text.loadingAgentPortal')}"
    collapse-title="${tPortal('text.collapseAllFolders')}"></sn-tree-panel>
`;
