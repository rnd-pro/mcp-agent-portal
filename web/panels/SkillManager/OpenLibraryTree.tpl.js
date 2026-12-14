import { tPortal } from '../../common/localization.js';

// The panel chrome names the library, so the tree toolbar holds the filter and the collapse action only.
export default `
  <sn-tree-panel
    ref="panel"
    aria-label="${tPortal('skillEditor.openLibraryFiles')}"
    filter-placeholder="${tPortal('text.filterPublicItems')}"
    placeholder="${tPortal('text.loadingOpenLibrary')}"
    collapse-title="${tPortal('text.collapseAllFolders')}"></sn-tree-panel>
`;
