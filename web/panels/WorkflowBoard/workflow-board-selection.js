import { GLOBAL_WORKSPACE_ID, routeBelongsToWorkspace } from '../../components/ProjectTabs/workspace-routes.js';

// Global and every project tab have their own workspace with a board and an inspector. A selection and a
// select request stay within the workspace of the panel that made them, so a hidden board that reloads
// never changes the card shown by the visible inspector.
const selectionEvents = new EventTarget();
const OUTSIDE_WORKSPACE = {};
let selections = new WeakMap();

/**
 * @param {Element} element a board or inspector panel
 * @returns {Element|null} its workspace, or null outside one
 */
export function selectionScope(element) {
  return element?.closest?.('pg-workspace') ?? null;
}

/**
 * @param {Element} element a board or inspector panel
 * @returns {string} the id of its workspace tab, or '' outside one
 */
export function workspaceIdOf(element) {
  return /** @type {{ _projectId?: string } | null} */ (selectionScope(element))?._projectId ?? '';
}

/**
 * A board on a tab shows the scope of that tab, also while the tab is hidden: the route of another tab
 * neither scopes nor selects on it.
 * @param {Element} element a board panel
 * @param {string} hash the current route
 * @returns {{projectId: string, ownsRoute: boolean}|null} null outside a tab
 */
export function boardWorkspace(element, hash) {
  let workspaceId = workspaceIdOf(element);
  if (!workspaceId) return null;
  return {
    projectId: workspaceId === GLOBAL_WORKSPACE_ID ? '' : workspaceId,
    ownsRoute: routeBelongsToWorkspace(workspaceId, hash),
  };
}

export function setWorkflowBoardSelection(selection = null, options = {}) {
  let scope = options.scope ?? null;
  let current = selections.get(scope ?? OUTSIDE_WORKSPACE) ?? null;
  if (!selection?.card && current?.card && options.preserveEmpty !== false) {
    return current;
  }
  selections.set(scope ?? OUTSIDE_WORKSPACE, selection);
  selectionEvents.dispatchEvent(new CustomEvent('workflow-board-selection-change', {
    detail: {
      scope,
      selection,
    },
  }));
  return selection;
}

export function getWorkflowBoardSelection(scope = null) {
  return selections.get(scope ?? OUTSIDE_WORKSPACE) ?? null;
}

// The inspector asks the board of its workspace to select a related card (parent, child, dependency).
export function requestWorkflowCardSelection(cardId = '', scope = null) {
  selectionEvents.dispatchEvent(new CustomEvent('workflow-card-select-request', {
    detail: {
      cardId,
      scope,
    },
  }));
}

export { selectionEvents };
