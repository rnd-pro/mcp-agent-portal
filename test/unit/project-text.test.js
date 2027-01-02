import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { projectTextBlock, readProjectText } from '../../src/node/orchestration/project-text.js';

const PROJECTS = {
  p1: { name: 'Shop', path: '/work/shop-folder', teamMemoryKey: 'shop-key' },
  p2: { name: 'Site', path: '/work/site' },
  p3: { name: 'Design / Print', path: '/work/print' },
  p4: { name: 'Research and Labs', path: '/work/labs' },
  p5: { name: 'Docs', path: '/work/docs-a' },
  p6: { name: 'docs', path: '/work/docs-b' },
};

let stateGraph = { get: path => (path === 'projects' ? PROJECTS : PROJECTS[path.split('/')[1]]) };

function read(text) {
  let { projects, ambiguous, unknown } = readProjectText(stateGraph, text);
  return [projects.map(project => project.id), ambiguous.map(item => item.text), unknown];
}

describe('project text of a request', () => {
  for (let [title, text, expected] of [
    ['an id', 'p1', [['p1'], [], []]],
    ['a key in another case', 'SHOP-KEY', [['p1'], [], []]],
    ['a folder name', 'shop-folder', [['p1'], [], []]],
    ['a typo, without a guess', 'Shpo', [[], [], ['Shpo']]],
    ['an unknown and a known name with a slash', 'Conveyor / Shop', [['p1'], [], ['Conveyor']]],
    ['a slash without spaces', 'shop/site', [['p1', 'p2'], [], []]],
    ['several separators', 'Shop, site; p3 & shop-key + Site\nResearch and Labs', [['p1', 'p2', 'p3', 'p4'], [], []]],
    ['the word and', 'Shop AND Site', [['p1', 'p2'], [], []]],
    ['a registered name with a slash', 'design / print', [['p3'], [], []]],
    ['a registered name with a slash among others', 'Shop / Design / Print / Blog', [['p1', 'p3'], [], ['Blog']]],
    ['a registered name with the word and among others', 'Site and Research and Labs', [['p2', 'p4'], [], []]],
    ['an unknown text with separators, in the words of the owner', 'Trade & customs, new tool', [[], [], ['Trade & customs, new tool']]],
    ['an ambiguous name beside a known one', 'docs / Shop', [['p1'], ['docs'], []]],
    ['a link, which is not a list of names', 'https://example.com/team/shop', [[], [], ['https://example.com/team/shop']]],
    ['a path, which is not a list of names', '/other/shop', [[], [], ['/other/shop']]],
    ['separators only', ' / , ', [[], [], []]],
    ['nothing', null, [[], [], []]],
  ]) {
    it(`reads ${title}`, () => assert.deepEqual(read(text), expected));
  }

  it('says nothing when the text is one known project', () => {
    assert.equal(projectTextBlock(stateGraph, 'Shop'), '');
    assert.equal(projectTextBlock(stateGraph, null), '');
  });

  it('names only ids and names of projects', () => {
    let block = projectTextBlock(stateGraph, 'docs / Shop / Blog');
    assert.match(block, /Identified \(id, name\): \[\["p1","Shop"\]\]/);
    assert.match(block, /"docs" matches p5, p6/);
    assert.match(block, /Not identified: \["Blog"\]/);
    assert.doesNotMatch(block, /\/work|shop-key/);
  });
});
