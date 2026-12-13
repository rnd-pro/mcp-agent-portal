// Home and every project tab have their own workspace with a board and an inspector. A selection and a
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
