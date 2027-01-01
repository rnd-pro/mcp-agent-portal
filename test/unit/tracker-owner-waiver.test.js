// The sentence by which the owner ends a task without a separate acceptance, as the tracker row states it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createRowTexts, ownerWaiver } from '../../src/node/tracker-queue/owner-waiver.js';

const WAIVER = 'No separate owner acceptance is required.';

function waiverOf(...stating) {
  return ownerWaiver({
    stating,
  }).sentence;
}

describe('the waiver of the owner', () => {
  it('is one of the documented sentences', () => {
    for (let sentence of [
      'No separate owner acceptance is required.',
      'No owner acceptance is required.',
      'Separate owner acceptance: not required',
      'Owner acceptance: not required',
      'owner acceptance: NOT required.',
    ]) assert.ok(waiverOf(sentence), sentence);
  });

  it('stands after a full stop, in a paragraph or on a line of its own', () => {
    for (let text of [
      `Set the margin. ${WAIVER} Use 12 px.`,
      `Set the margin\n\n${WAIVER}\n\nUse 12 px`,
      'Set the margin.\nOwner acceptance: not required\nUse 12 px.',
      `- Set the margin.\n- ${WAIVER}`,
      'Set the margin.\r\nNo separate owner\r\nacceptance is required.',
    ]) assert.ok(waiverOf(text), text);
    assert.ok(waiverOf('Set the margin.', WAIVER));
  });

  it('does not count with a condition or an exception, or as a part of something else', () => {
    for (let text of [
      'No separate owner acceptance is required if the tests pass.',
      'If the tests pass, no separate owner acceptance is required.',
      'If the tests pass,\nno separate owner acceptance is required.',
      'If the tests pass:\n\nNo separate owner acceptance is required.',
      'If the tests pass\nNo separate owner acceptance is required.',
      'If the tests pass...\nNo separate owner acceptance is required.',
      'No separate owner acceptance is required\nfor the texts.',
      'No separate owner acceptance is required, except for the header.',
      'No separate owner acceptance is required. Except for the header.',
      'No separate owner acceptance is required. Only for the texts.',
      'No separate owner acceptance is required. This applies to the texts only.',
      'For a small change, e.g. no separate owner acceptance is required.',
      '"No separate owner acceptance is required."',
      '```\nNo separate owner acceptance is required.\n```',
      'No separate acceptance is required.',
      'No review is required.',
      'Owner acceptance is not required.',
      'Owner acceptance: required',
      'Is no separate owner acceptance is required?',
      '',
    ]) assert.equal(waiverOf(text), null, text);
  });

  it('names why a sentence that is there does not count, and nothing without one', () => {
    let problemOf = text => ownerWaiver({
      stating: [
        text,
      ],
    }).problem;
    assert.match(problemOf('No owner acceptance is required if the tests pass.'), /is limited or part of another one: "No owner/);
    assert.match(problemOf(`${WAIVER} Except for the header.`), /is limited by the next one: "Except for the header\."/);
    assert.equal(problemOf('Set the margin.'), null);
    assert.equal(problemOf(WAIVER), null);
  });

  it('does not count beside a sentence that asks for the acceptance of the owner', () => {
    for (let text of [
      'Owner acceptance is required.',
      'Separate owner acceptance: required',
      'The owner accepts the result.',
      'Wait for the approval of the owner.',
      'Acceptance is required for the header.',
    ]) {
      assert.equal(waiverOf(`${WAIVER} ${text}`), null, text);
      assert.equal(waiverOf(WAIVER, text), null, text);
      let { sentence, problem } = ownerWaiver({ stating: [WAIVER], others: [text] });
      assert.equal(sentence, null, text);
      assert.ok(problem.startsWith('another sentence of the row contradicts') && problem.includes(text), problem);
    }
    assert.ok(ownerWaiver({ stating: [WAIVER], others: ['The acceptance criteria are in the tests.'] }).sentence);
    assert.ok(waiverOf(`${WAIVER} Owner acceptance: not required.`));
  });

  it('is never read from a column the queue writes, the title or the criteria', () => {
    let rowTexts = createRowTexts({
      contextFields: ['notes', 'notification', 'stage'],
      cardFields: {
        acceptance: 'criteria',
      },
      inputFields: ['title', 'description', 'notes', 'criteria'],
      stageField: 'stage',
    });
    let waiverIn = (field, row = {}) => ownerWaiver(rowTexts({
      title: '',
      description: '',
      ...row,
      fields: {
        [field]: WAIVER,
      },
    })).sentence;
    assert.ok(waiverIn('notes'));
    for (let field of ['notification', 'stage', 'criteria']) assert.equal(waiverIn(field), null, field);
    assert.equal(waiverIn('other', { title: WAIVER }), null);
  });
});
