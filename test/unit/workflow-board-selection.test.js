import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  getWorkflowBoardSelection,
  requestWorkflowCardSelection,
  selectionEvents,
  selectionScope,
  setWorkflowBoardSelection,
} from '../../web/panels/WorkflowBoard/workflow-board-selection.js';

// Home and each project tab have their own board and inspector. A hidden board that reloads after a
// live update published its own first card, and the visible inspector switched to that card.
describe('workflow board selection per workspace', () => {
  let panelIn = workspace => ({
    closest: selector => (selector === 'pg-workspace' ? workspace : null),
  });

  it('keeps each workspace on its own selected card', () => {
    let home = {};
    let project = {};
    let seen = [];
    let listener = event => seen.push(event.detail);
    selectionEvents.addEventListener('workflow-board-selection-change', listener);
    try {
      setWorkflowBoardSelection({ card: { id: 'api-endpoint' } }, { scope: selectionScope(panelIn(home)) });
      setWorkflowBoardSelection({ card: { id: 'api-backlog-1' } }, { scope: selectionScope(panelIn(project)) });
      assert.equal(getWorkflowBoardSelection(home).card.id, 'api-endpoint');
      assert.equal(getWorkflowBoardSelection(project).card.id, 'api-backlog-1');
      assert.deepEqual(seen.map(detail => [detail.scope === home ? 'home' : 'project', detail.selection.card.id]), [
        [
          'home',
          'api-endpoint',
        ],
        [
          'project',
          'api-backlog-1',
        ],
      ]);
    } finally {
      selectionEvents.removeEventListener('workflow-board-selection-change', listener);
    }
  });

  it('sends a related card request with the workspace of the inspector', () => {
    let home = {};
    let requests = [];
    let listener = event => requests.push(event.detail);
    selectionEvents.addEventListener('workflow-card-select-request', listener);
    try {
      requestWorkflowCardSelection('checkout', selectionScope(panelIn(home)));
      requestWorkflowCardSelection('checkout');
    } finally {
      selectionEvents.removeEventListener('workflow-card-select-request', listener);
    }
    assert.equal(requests[0].scope, home);
    assert.equal(requests[1].scope, null);
    assert.equal(selectionScope(null), null);
  });
});
