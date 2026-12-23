import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { readReflection } from '../../src/node/observe/reflections.js';
import { createCloudTeamMemory } from '../../src/node/team-memory/cloud-team-memory.js';

const ENTRY_ID = 'entry-point-document-0001';
const REFLECTIONS = 'workspace/shop/reflections.md';
const DOCUMENTS = {
  'shop-context-document-01': '# Shop',
  'shop-reflections-docum-01': '# Reflections\n\n## Observations\n\nThe build is slow.',
};

function read(projects, { entries = [], projectId = 'p1' } = {}) {
  let link = (path, id) => `[${path}](https://docs.google.com/document/d/${id}/edit)`;
  let entry = [
    link('workspace/shop/context.md', 'shop-context-document-01'),
    link(REFLECTIONS, 'shop-reflections-docum-01'),
    ...entries.map(([path, id]) => link(path, id)),
  ].join('\n');
  let memory = createCloudTeamMemory({
    entryPoint: ENTRY_ID,
    readDocument: async id => (id === ENTRY_ID ? entry : DOCUMENTS[id]),
    readRevision: async () => '1',
  });
  let workspace = {
    routeAccess: async (route, documents) => ({
      docsRead: true,
      documents: documents.map(({ id }) => ({ id, read: true })),
    }),
  };
  let graph = { get: path => (path === 'projects' ? projects : projects[path.split('/')[1]]) };
  return readReflection(graph, projectId, { memory, workspace });
}

describe('the reflections of a project', () => {
  it('come from the workspace of its stored key, whatever its name is', async () => {
    let reflection = await read({ p1: { name: 'Renamed', path: '/work/moved', teamMemoryKey: 'shop' } });
    assert.equal(reflection.path, REFLECTIONS);
    assert.match(reflection.text, /The build is slow/);
    await assert.rejects(read({ p1: { name: 'Shop', teamMemoryKey: 'gone' } }), /no unique Team Memory path/);
  });

  it('are refused when the workspace is shared by name or the path names two documents', async () => {
    assert.equal((await read({ p1: { name: 'Shop' } })).path, REFLECTIONS);
    await assert.rejects(read({ p1: { name: 'Shop' }, p2: { name: 'shop' } }), /no unique Team Memory path/);
    await assert.rejects(read({ p1: { name: 'Shop' } }, {
      entries: [[REFLECTIONS, 'shop-reflections-docum-02']],
    }), /no unique Team Memory path/);
  });
});
