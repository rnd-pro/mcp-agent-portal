// The questions of a task's cards as one text for the tracker row.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  questionsWithNotice, questionWithOptions, waitingRollupReport, withChildQuestions,
} from '../../src/node/tracker-queue/tracker-reports.js';

const PAINT = [
  'A: Paint it green.',
  'B: Paint it red.',
  'C: Leave it as it is.',
];

function asking(id, question, options) {
  return {
    id,
    title: `Part ${id}`,
    state: 'person',
    question,
    questionKey: `${id}:run`,
    options,
  };
}

let own = (reason, options) => ({
  state: 'waiting',
  kind: 'decision',
  reason,
  options,
  questions: [
    {
      key: 'main:run',
      text: reason,
    },
  ],
});

let rowText = (...children) => waitingRollupReport(children).reason;

describe('the options of a question on the tracker row', () => {
  it('lists the labels below the question, one per line', () => {
    assert.equal(questionWithOptions('Which colour?', PAINT), `Which colour?\n${PAINT.join('\n')}`);
    assert.equal(rowText(asking('a', 'Which colour?', PAINT)), `Part a: Which colour?\n${PAINT.join('\n')}`);
    assert.equal(questionWithOptions('Which colour?', []), 'Which colour?');
  });

  it('lists no label when the question holds them all, else every one, and does not take a part of a word for one', () => {
    assert.equal(questionWithOptions(`Which? ${PAINT.join(' ')}`, PAINT), `Which? ${PAINT.join(' ')}`);
    assert.equal(questionWithOptions('Use Oak or something else?', ['Oak', 'Pine']), 'Use Oak or something else?\nOak\nPine');
    assert.equal(questionWithOptions('Should we keep Blue?', ['Blue', 'Green', 'Red']), 'Should we keep Blue?\nBlue\nGreen\nRed');
    assert.equal(questionWithOptions('Is Nora in Oakland?', ['No', 'Oak']), 'Is Nora in Oakland?\nNo\nOak');
  });

  it('separates several questions, so each one stands with its own options', () => {
    assert.equal(rowText(asking('a', 'Which colour?', PAINT), asking('b', 'Which wood?', ['Oak', 'Pine']), asking('c', 'When?', [])),
      `Part a: Which colour?\n${PAINT.join('\n')}\n\nPart b: Which wood?\nOak\nPine\n\nPart c: When?`);
  });

  it('keeps the text of questions without options as it was', () => {
    assert.equal(rowText(asking('a', 'Which colour?', []), asking('b', 'Which wood?')), 'Part a: Which colour?; Part b: Which wood?');
  });

  it('shows the options of the card itself before the questions of its children', () => {
    let { reason, questions, ...rest } = withChildQuestions(own('Which plan?', ['Short', 'Long']), [asking('a', 'Which colour?', PAINT)]);
    assert.equal(reason, `Which plan?\nShort\nLong\n\nPart a: Which colour?\n${PAINT.join('\n')}`);
    assert.deepEqual(questions, [
      {
        key: 'main:run',
        text: 'Which plan?\nShort\nLong',
      },
      {
        key: 'a:run',
        text: `Part a: Which colour?\n${PAINT.join('\n')}`,
      },
    ]);
    assert.equal(Object.hasOwn(rest, 'options'), false);
  });

  it('leaves out a child question the card repeats only when its options stand there too', () => {
    let child = asking('a', 'Which colour?', PAINT);
    assert.equal(withChildQuestions(own('Which colour?', PAINT), [child]).reason, `Which colour?\n${PAINT.join('\n')}`);
    assert.match(withChildQuestions(own('Which colour?', []), [child]).reason, /\n\nPart a: Which colour\?\nA: Paint it green\./);
  });

  it('separates a notice from questions with options', () => {
    let notice = {
      state: 'waiting',
      reason: 'The tool is missing.',
    };
    assert.equal(questionsWithNotice(notice, [asking('a', 'Which wood?', ['Oak', 'Pine'])]).reason,
      'Part a: Which wood?\nOak\nPine\n\nThe tool is missing.');
    assert.equal(questionsWithNotice(notice, [asking('a', 'Which wood?', [])]).reason, 'Part a: Which wood?; The tool is missing.');
  });

  it('shortens a long question before it leaves out an option', () => {
    let question = `Which colour? ${'The old paint is worn. '.repeat(90)}`;
    let text = rowText(asking('a', question, PAINT));
    assert.ok(text.length <= 1500, `${text.length}`);
    assert.match(text, /^Part a: Which colour\? The old paint .*…\nA: /);
    assert.ok(text.endsWith(PAINT.join('\n')));
  });

  it('shows every question with its options while there is room for two', () => {
    let long = `Which colour? ${'The old paint is worn. '.repeat(90)}`;
    let text = rowText(asking('a', long, PAINT), asking('b', long, PAINT));
    assert.ok(text.length <= 1500, `${text.length}`);
    assert.equal(text.split(PAINT.join('\n')).length, 3);
    assert.doesNotMatch(text, /more$/);
  });

  it('gives the room a short question leaves to the longer ones', () => {
    let options = ['A', 'B', 'C'].map(letter => `${letter}: ${'word '.repeat(70)}end`);
    let text = rowText(asking('a', `Which text? ${'word '.repeat(300)}`, options), asking('b', 'Which wood?', ['Oak', 'Pine']));
    assert.ok(text.length <= 1500, `${text.length}`);
    assert.ok(text.endsWith(`${options.join('\n')}\n\nPart b: Which wood?\nOak\nPine`), text);
  });

  it('shows a question of usual length and its options in full, also beside other questions', () => {
    let question = 'Which option do you choose, and for A or B, do you accept the terms of the paint supplier for the whole order, with every '
      + 'later delivery to the garden house, the fence and the shed, as they stand on the page of the supplier today (https://example.org/terms)?';
    let options = [
      'A: Order the outdoor paint now and accept the terms of the supplier today',
      'B: Order the indoor paint, accept the terms and repaint in spring',
      'C: Order nothing and leave the fence as it is',
    ];
    assert.ok(question.length > 250);
    let full = id => `Part ${id}: ${question}\n${options.join('\n')}`;
    assert.equal(rowText(asking('a', question, options)), full('a'));
    assert.equal(rowText(asking('a', question, options), asking('b', question, options)), `${full('a')}\n\n${full('b')}`);
  });

  it('keeps the shorter limit for questions without options', () => {
    let long = 'The old paint is worn. '.repeat(90);
    assert.ok(rowText(asking('a', long), asking('b', long)).length <= 400 + 10);
    let plain = rowText(asking('a', long), asking('b', 'Which wood?', ['Oak', 'Pine'])).split('\n\n')[0];
    assert.equal(plain, rowText(asking('a', long), asking('b', 'Which wood?')).split('; ')[0]);
  });

  it('ignores blank labels', () => {
    assert.equal(questionWithOptions('Which one', ['', ' \n ']), 'Which one');
    assert.equal(questionWithOptions('Which one', ['', 'Oak']), 'Which one\nOak');
  });

  it('keeps every question with its options when shortened questions keep long links', () => {
    for (let count of [2, 3, 4]) {
      let children = Array.from({ length: count }, (_, index) => asking(`${index}`,
        `${'The old paint is worn. '.repeat(20)}Do you accept (https://example.org/terms/${index}/${'part/'.repeat(12)}end)?`, PAINT));
      let text = rowText(...children);
      assert.ok(text.length <= 1500, `${count} cards: ${text.length}`);
      assert.equal(text.split(PAINT.join('\n')).length, count + 1, `${count} cards`);
      for (let index of children.keys()) assert.ok(text.includes(`https://example.org/terms/${index}/${'part/'.repeat(12)}end`));
    }
  });

  it('leaves out no question because of the length of its links', () => {
    let links = ['terms', 'prices', 'dates'].map(name => `https://example.org/${name}/${'part/'.repeat(12)}end`);
    let children = ['a', 'b', 'c', 'd'].map(id => asking(id, `${'The old paint is worn. '.repeat(20)}Do you accept ${links.join(' and ')}?`, PAINT));
    let text = rowText(...children);
    assert.equal(text.split(PAINT.join('\n')).length, 5);
    assert.doesNotMatch(text, /more$|not shown here/);
  });

  it('lists a label again that stood only in the part of the question that was cut', () => {
    let question = `${'The old paint is worn. '.repeat(90)}Which? ${PAINT.join(' ')}`;
    assert.ok(rowText(asking('a', question, PAINT)).endsWith(PAINT.join('\n')));
  });

  it('says how many options it leaves out, and cuts none', () => {
    let options = ['A', 'B', 'C', 'D'].map(letter => `${letter}: ${'word '.repeat(110)}end`);
    let text = rowText(asking('a', 'Which text?', options));
    let lines = text.split('\n');
    assert.deepEqual(lines.slice(1, -1), options.slice(0, 2));
    assert.equal(lines.at(-1), '2 of 4 options are not shown here. Open the card to read them.');
  });
});

describe('the links of a question on the tracker row', () => {
  let long = 'Please read the text first. '.repeat(20);

  it('shows a link once that has brackets or punctuation around it', () => {
    for (let question of [
      'Do you accept the terms (https://example.org/terms)?',
      'Do you accept "https://example.org/terms"?',
      'Do you accept [the terms](https://example.org/terms)?',
    ]) assert.equal(rowText(asking('a', question)), `Part a: ${question}`);
  });

  it('adds a link of the cut part without the punctuation around it', () => {
    assert.match(rowText(asking('a', `${long}Do you accept the terms (https://example.org/terms)?`)), /… https:\/\/example\.org\/terms$/);
    assert.match(rowText(asking('a', `${long}See https://example.org/Oak_(tree).`)), /… https:\/\/example\.org\/Oak_\(tree\)$/);
  });

  it('shows a link once wherever the question is cut', () => {
    for (let lead = 330; lead < 420; lead++) {
      let text = rowText(asking('a', `${'x'.repeat(lead)} (https://example.org/terms)? ${'more '.repeat(40)}`));
      assert.deepEqual(text.match(/https?:[^\s)]*/g), ['https://example.org/terms'], text);
    }
  });

  it('leaves no piece of a link that stands twice, or in its own link text', () => {
    let link = 'https://example.org/terms';
    for (let question of [`See ${link} first. ${'x'.repeat(300)} Then ${link} again.`, `${'x'.repeat(330)} [${link}](${link}) ${'more '.repeat(40)}`]) {
      for (let lead = 0; lead < 90; lead++) {
        let text = rowText(asking('a', `${'y'.repeat(lead)} ${question}`));
        for (let shown of text.match(/https?:[^\s)\]]*/g)) assert.equal(shown, link, text);
      }
    }
  });

  it('keeps the brackets of a link itself', () => {
    assert.match(rowText(asking('a', `${long}See https://example.org/list[1].`)), /… https:\/\/example\.org\/list\[1\]$/);
  });
});

describe('very long questions on the tracker row', () => {
  const LENGTH = 200_000;
  let repeated = text => text.repeat(Math.floor(LENGTH / text.length));

  it('are formatted without noticeable delay', () => {
    let link = 'https://example.org/';
    let questions = [
      ...[')', ']', '.', '.)', 'https://example.org/', '](https://example.org/'].map(text => link + repeated(text)),
      `${link}${'('.repeat(LENGTH / 2)}${')'.repeat(LENGTH / 2)}`,
      ...['word ', 'a', '(', ' ', '\n ', `[${link}](${link}) `].map(repeated),
      Array.from({ length: LENGTH / 25 }, (_, index) => link + index).join(' '),
      `${'ab '.repeat(300)}${link}${'p'.repeat(1300)} ${repeated('z ')}`,
    ];
    let started = performance.now();
    for (let question of questions) {
      for (let options of [[], PAINT, ['a', 'b'], ['a'.repeat(LENGTH / 2), 'b'], Array(8).fill('w '.repeat(LENGTH / 16))]) {
        rowText(asking('a', question, options));
        withChildQuestions(own(question, options), [asking('a', question, options)]);
      }
    }
    // Far above the usual time, far below the minutes of a quadratic search.
    assert.ok(performance.now() - started < 15_000);
  });

  it('are cut between words, and so are long labels, with a visible mark', () => {
    let text = questionWithOptions(repeated('word '), ['Oak '.repeat(1000), 'Pine']);
    let [question, oak, pine] = text.split('\n');
    assert.ok(question.length <= 10_000 && question.endsWith('word…'), question.slice(-20));
    assert.ok(oak.length <= 1_000 && oak.endsWith('Oak…'), oak.slice(-20));
    assert.equal(pine, 'Pine');
  });

  it('keep ten links and count the others, so the next question stays', () => {
    let links = Array.from({ length: 300 }, (_, index) => `https://example.org/${index}`);
    let text = rowText(asking('a', `${'word '.repeat(400)}${links.join(' ')}`, PAINT), asking('b', 'Which wood?', ['Oak', 'Pine']));
    let [first, second] = text.split('\n\n');
    assert.deepEqual(first.match(/https:\S+/g), links.slice(0, 10));
    assert.match(first, /\/9 290 more links\nA: Paint it green\./);
    assert.equal(second, 'Part b: Which wood?\nOak\nPine');
  });

  it('fit a cell together, also with very long links', () => {
    let children = Array.from({ length: 30 }, (_, index) => asking(String(index).padStart(2, '0'), `See https://example.org/${'part/'.repeat(1900)}${index}`, PAINT));
    let text = rowText(...children);
    assert.ok(text.length < 45_000, `${text.length}`);
    assert.match(text, /\n\n\d+ more$/);
  });
});
