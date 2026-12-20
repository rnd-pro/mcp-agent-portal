// Page expression: the pane headers (level 2) of the visible workspace panels with their geometry, title text
// and the title and component of the enclosing panel. `align` marks the library pane headers that must line up with
// neighbours; the workflow board controls strip wraps on narrow panes and is only compared across load states.
export const PANE_HEADERS = [
  {
    selector: 'sn-section-header[level="pane"]',
    title: '.sn-section-title',
    align: true,
  },
  {
    selector: '.sn-list-detail-header',
    title: '.sn-list-detail-title',
    align: true,
  },
  {
    selector: '.sn-tree-panel-toolbar',
    title: '.sn-tree-panel-title',
    align: true,
  },
  {
    selector: '.sv-header',
    title: '.sv-filename',
    align: true,
  },
  {
    selector: '.wb-controls',
    title: '',
    align: false,
  },
];

export const paneHeaderProbe = `(() => {
  let kinds = ${JSON.stringify(PANE_HEADERS)};
  let workspace = document.querySelector('pg-workspace:not([hidden])');
  let visible = (element) => {
    let rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 && !element.closest('[hidden]') && getComputedStyle(element).visibility !== 'hidden';
  };
  let round = (value) => Math.round(value * 10) / 10;
  let text = (element) => (element?.textContent || '').replace(/\\s+/g, ' ').trim();
  let headers = [];
  for (let panel of workspace?.querySelectorAll('layout-node[node-type=panel]') || []) {
    let content = panel.querySelector(':scope > .panel-view > .panel-content');
    if (!content || !visible(content)) continue;
    let panelTitle = text(panel.querySelector(':scope > .panel-view > .panel-header .panel-title'));
    let contentTop = content.getBoundingClientRect().top;
    for (let kind of kinds) {
      for (let element of content.querySelectorAll(kind.selector)) {
        if (!visible(element)) continue;
        let rect = element.getBoundingClientRect();
        let owner = element.closest('[class*="pg-"], pg-git-changes, pg-file-tree, pg-code-viewer') || content.firstElementChild;
        headers.push({
          key: [owner?.localName || 'panel', kind.selector, element.closest('.sn-list-detail-sidebar') ? 'list' : element.closest('.sn-list-detail-main') ? 'detail' : ''].join(' '),
          align: kind.align,
          atPaneTop: Math.abs(rect.top - contentTop) <= 1 || Boolean(element.closest('sn-list-detail-shell')),
          top: round(rect.top),
          bottom: round(rect.bottom),
          height: round(rect.height),
          left: round(rect.left),
          title: kind.title ? text(element.querySelector(kind.title)) : '',
          panelTitle,
          panel: content.firstElementChild?.localName || '',
        });
      }
    }
  }
  return headers;
})()`;

// Page expression: the components of the visible workspace panels (the first child of each shown panel content).
export const visiblePanelsProbe = `(() => {
  let workspace = document.querySelector('pg-workspace:not([hidden])');
  return [...(workspace?.querySelectorAll('layout-node[node-type=panel] > .panel-view > .panel-content') || [])]
    .filter((content) => {
      let rect = content.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1 && !content.closest('[hidden]');
    })
    .map((content) => content.firstElementChild?.localName || '');
})()`;
