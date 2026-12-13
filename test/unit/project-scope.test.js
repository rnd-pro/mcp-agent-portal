import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pathProjectId, recordInScope, recordProjectId } from '../../web/common/project-scope.js';

let projects = [
  {
    id: 'p-web',
    path: '/work/shop-web',
  },
  {
    id: 'p-api',
    path: '/work/shop-api',
  },
  {
    id: 'p-api-docs',
    path: '/work/shop-api/docs',
  },
];

let lookups = {
  projects,
  chats: {
    'chat-1': {
      projectId: 'p-web',
    },
  },
  cards: {
    'card-1': {
      projectId: 'p-api',
    },
  },
  tasks: {
    'task-1': {
      chatId: 'chat-1',
    },
  },
};

describe('project scoping of runtime records', () => {
  it('resolves a path to the deepest registered project and ignores sibling prefixes', () => {
    assert.equal(pathProjectId('/work/shop-api/src/index.js', projects), 'p-api');
    assert.equal(pathProjectId('/work/shop-api/docs/a.md', projects), 'p-api-docs');
    assert.equal(pathProjectId('/work/shop-api-v2/x.js', projects), null);
    assert.equal(pathProjectId('relative/path', projects), null);
  });

  it('reads the project from the record, its chat, card, task or path', () => {
    assert.equal(recordProjectId({ projectId: 'p-api' }, lookups), 'p-api');
    assert.equal(recordProjectId({ chatId: 'chat-1' }, lookups), 'p-web');
    assert.equal(recordProjectId({ workflowCardId: 'card-1' }, lookups), 'p-api');
    assert.equal(recordProjectId({ params: { arguments: { task_id: 'task-1' } } }, lookups), 'p-web');
    assert.equal(recordProjectId({ args: { cwd: '/work/shop-web' } }, lookups), 'p-web');
    assert.equal(recordProjectId({ tool: 'crash' }, lookups), null);
  });

  it('shows everything on Home and only own records in a project tab', () => {
    let records = [
      { chatId: 'chat-1' },
      { workflowCardId: 'card-1' },
      { tool: 'unscoped' },
    ];
    assert.equal(records.filter((record) => recordInScope(record, null, lookups)).length, 3);
    assert.deepEqual(records.filter((record) => recordInScope(record, 'p-web', lookups)), [
      { chatId: 'chat-1' },
    ]);
  });
});
