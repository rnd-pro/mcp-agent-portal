// The owner's view of the improvement proposals: a choice holds only for the text it was made for, and an item says
// what it lacks for an approval.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DISCUSSION_CARD_ID } from '../../src/iso/workflow-board.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { keptSelection, proposalLists, trackerNotices } from '../../web/panels/WorkflowBoard/improvement-proposals-view-model.js';
import { cardFooterChips, workflowCardDisplayTitle } from '../../web/panels/WorkflowBoard/workflow-card-presentation.js';

let item = (id, values = {}) => ({
  id,
  kind: 'problem',
  projectId: 'shop',
  projectName: 'Shop',
  finding: id,
  proposedChange: 'Change',
  expectedBenefit: null,
  acceptanceCriteria: ['Works'],
  evidence: [],
  repeats: 1,
  state: 'open',
  revision: 1,
  tasks: [],
  history: [],
  ...values,
});
let view = {
  selection: new Map(),
  notices: new Map(),
};

describe('improvement proposals view', () => {
  it('says why no tracker row is written and which rows it leaves alone, only while the rows are on', () => {
    let status = {
      enabled: true,
      problem: {
        code: 'write_permission_missing',
        message: '',
      },
      conflicts: [
        {
          taskId: 'portal-proposals:one',
          code: 'edited',
          rows: ['7'],
          columns: ['Status'],
        },
      ],
    };
    let [problem, conflict] = trackerNotices(status).map((notice) => notice.text);
    assert.match(problem, /may not write/);
    assert.match(conflict, /row 7 was changed by a person \(Status\)/);
    assert.match(trackerNotices({
      ...status,
      problem: {
        code: 'ETIMEDOUT',
        message: 'no answer',
      },
      conflicts: [],
    })[0].text, /tried again: no answer/);
    assert.deepEqual(trackerNotices({
      ...status,
      enabled: false,
    }), []);
  });

  it('drops the choice of an item that changed, was decided or is gone', () => {
    let selection = new Map([['same', 1], ['changed', 1], ['deferred', 1], ['gone', 1]]);
    let kept = keptSelection(selection, [
      item('same'),
      item('changed', { revision: 2 }),
      item('deferred', { state: 'deferred' }),
    ]);
    assert.deepEqual([...kept], [['same', 1]]);
  });

  it('puts what needs the owner first and keeps rejected items apart', () => {
    let lists = proposalLists([
      item('done', { state: 'done' }),
      item('rejected', { state: 'rejected' }),
      item('open'),
      item('review', { state: 'needs_review' }),
    ], view);
    assert.deepEqual(lists.current.map((row) => row.proposalId), ['review', 'open', 'done']);
    assert.deepEqual(lists.rejected.map((row) => row.proposalId), ['rejected']);
  });

  it('offers no approval without a registered project or criteria', () => {
    let { current } = proposalLists([
      item('project', { projectName: null }),
      item('criteria', { acceptanceCriteria: [] }),
    ], view);
    assert.deepEqual(current.map((row) => row.approvable), [false, false]);
    assert.ok(current.every((row) => row.missingText));
  });

  it('names the board card in the interface language with the count to decide', () => {
    configurePortalLocalization({
      settings: {
        localization: {
          mode: 'ru',
        },
      },
      storage: {
        getItem: () => null,
      },
      document: {
        documentElement: {
          dataset: {},
        },
      },
    });
    let card = {
      id: DISCUSSION_CARD_ID,
      title: 'Improvement proposals',
      columnId: 'needs-decision',
      metadata: {
        proposals: {
          open: 2,
          needs_review: 1,
          rejected: 4,
        },
      },
    };
    assert.equal(workflowCardDisplayTitle(card), 'Предложения по улучшению');
    assert.deepEqual(cardFooterChips(card).map((chip) => chip.label), ['Ждут решения: 3']);
  });
});
