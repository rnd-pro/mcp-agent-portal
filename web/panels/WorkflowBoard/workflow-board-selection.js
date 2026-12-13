const selectionEvents = new EventTarget();
let currentSelection = null;

export function setWorkflowBoardSelection(selection = null, options = {}) {
  if (!selection?.card && currentSelection?.card && options.preserveEmpty !== false) {
    return currentSelection;
  }
  currentSelection = selection;
  selectionEvents.dispatchEvent(new CustomEvent('workflow-board-selection-change', {
    detail: currentSelection,
  }));
  return currentSelection;
}

export function getWorkflowBoardSelection() {
  return currentSelection;
}

// The inspector asks the board to select a related card (parent, child, dependency).
export function requestWorkflowCardSelection(cardId = '') {
  selectionEvents.dispatchEvent(new CustomEvent('workflow-card-select-request', {
    detail: { cardId },
  }));
}

export { selectionEvents };
