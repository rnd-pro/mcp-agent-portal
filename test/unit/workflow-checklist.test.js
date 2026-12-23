import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { assignChecklist, checklistReport, normalizeChecklistLoop } from '../../src/iso/workflow-checklist.js';

describe('checklist lines', () => {
  it('reads the items of a plan and keeps explicit ids', () => {
    let checklist = assignChecklist('Plan\n- [ ] C2: second\n- [ ] first\n- [x] old\n- plain', {
      planRunId: 'r1',
      scope: 's',
      revision: null,
      at: 1,
    });
    assert.deepEqual(checklist.items.map(item => [item.id, item.text]), [['C2', 'second'], ['C3', 'first']]);
    assert.equal(assignChecklist('No items.', {
      planRunId: 'r1',
      scope: 's',
      revision: null,
      at: 1,
    }), null);
  });

  it('reads status lines, the last one per item, and ignores an echoed template or a line without evidence', () => {
    assert.deepEqual(checklistReport([
      'ITEM C1: TRIED - port busy',
      '- **ITEM C1: DONE** - `npm test` passes',
      'ITEM C2: DONE - <evidence: command and result, or file>',
      'ITEM C3: DONE',
      'ITEM NEW: FAIL - focus ring',
    ].join('\n')).map(line => [line.id, line.status, line.note]), [
      ['C1', 'DONE', '`npm test` passes'],
      ['NEW', 'FAIL', 'focus ring'],
    ]);
  });

  it('reads the lines of every turn of a run, and the later statement about an item wins', () => {
    let separator = '\n\n--- next turn of the same run ---\n\n';
    let read = turns => [separator, '\n\n'].map(join => checklistReport(turns.join(join)).map(line => [line.id, line.status]));
    let same = lines => [lines, lines];
    assert.deepEqual(read(['ITEM C1: DONE - ok\nITEM C2: TRIED - no\nWORKFLOW_RESULT: completed', 'The server is stopped.']),
      same([['C1', 'DONE'], ['C2', 'TRIED']]), 'a closing remark drops nothing');
    assert.deepEqual(read(['ITEM C1: DONE - ok', 'ITEM C1: BLOCKED - the background test failed']), same([['C1', 'BLOCKED']]));
    assert.deepEqual(read(['ITEM C1: DONE - ok', 'ITEM C1: BLOCKED']), same([['C1', 'BLOCKED']]), 'also without a cause');
    assert.deepEqual(read(['ITEM C1: BLOCKED - port', 'ITEM C1: DONE']), same([['C1', 'BLOCKED']]), 'DONE needs evidence');
    assert.deepEqual(read(['WORKFLOW_RESULT: completed', 'ITEM C2: DONE - ok']), same([['C2', 'DONE']]));
    assert.deepEqual(read(['ITEM NEW: FAIL - ring', 'ITEM NEW: FAIL - ring']), same([['NEW', 'FAIL']]));
  });

  it('is off unless enabled is exactly true, and null removes a limit', () => {
    assert.equal(normalizeChecklistLoop(undefined), null);
    assert.equal(normalizeChecklistLoop({ enabled: 'true' }).enabled, false);
    assert.equal(normalizeChecklistLoop({
      enabled: true,
      maxTokens: null,
    }).maxTokens, null);
  });
});
