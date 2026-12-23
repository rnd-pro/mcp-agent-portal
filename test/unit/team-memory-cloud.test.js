import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createCloudTeamMemory,
  createWorkspaceDocReader,
  createWorkspaceRevisionReader,
  documentId,
  parseCatalog,
  skillPath,
  TeamMemoryError,
} from '../../src/node/team-memory/cloud-team-memory.js';
import { prepareRunContext } from '../../src/node/team-memory/run-preparation.js';
import { cloudTeamMemory, teamMemoryAgentPrompt } from '../../src/node/team-memory/team-memory-agents.js';
import { createServiceRegistry } from '../../src/node/plugins/plugin-services.js';

const ENTRY_ID = 'entry-point-document-0001';

function docUrl(id) {
  return `https://docs.google.com/document/d/${id}/edit`;
}

const ENTRY_MARKDOWN = [
  '# Team Memory entry point',
  `[Open the metadata catalog](${docUrl('catalog-document-000001')})`,
  `[agents/orchestrator.md](${docUrl('agent-orchestrator-00001')})  `,
  `[agents/qa\\_engineer.md](${docUrl('agent-qa-engineer-000001')})  `,
  `[agents/reviewer.md](${docUrl('agent-reviewer-000000001')})  `,
  `[agents/writer.md](${docUrl('agent-writer-0000000001')})`,
  `[skills/process/testing-discipline.md](${docUrl('skill-testing-000000001')})`,
  `[skills/ui/css-guide/SKILL.md](${docUrl('skill-css-guide-00000001')})`,
  '',
  'workspace/demo/context.md  ',
  `https\\://docs.google.com/document/d/project-context-0000001/edit`,
  'Some prose that is not a path.',
  `https\\://docs.google.com/document/d/unrelated-document-0001/edit`,
].join('\n');

const DOCUMENTS = {
  [ENTRY_ID]: ENTRY_MARKDOWN,
  'agent-orchestrator-00001': '﻿---\nname: orchestrator\ndescription: Decomposes and delegates\nrole: orchestrator\n\nresource_group: implementation\n\nskills: []\n---\n\nYou are the orchestrator.',
  'agent-qa-engineer-000001': '---\nname: qa_engineer\ndescription: Tests things\nskills: [testing-discipline]\n---\nCheck it. {{skill:css-guide}}',
  'agent-writer-0000000001': '---\nname: writer\ndescription: Writes\nrole: executor\nskills: [missing-skill]\n---\nWrite.',
  'agent-reviewer-000000001': '---\nname: reviewer\ndescription: Reviews\nrole: executor\nskills: [testing-discipline]\n---\nReview it.',
  'skill-testing-000000001': '---\nname: testing-discipline\n---\nTest what matters.',
  'skill-css-guide-00000001': 'Use nesting.',
};

function fakeReader() {
  let calls = [];
  let read = async (id, mimeType) => {
    calls.push([
      id,
      mimeType,
    ]);
    if (!(id in DOCUMENTS)) throw new TeamMemoryError('unavailable', `no document ${id}`);
    return DOCUMENTS[id].replace(/^﻿/, '');
  };
  return {
    calls,
    read,
  };
}

describe('Team Memory in Google Workspace', () => {
  it('returns cloud cards without prompts, using the entry index when the metadata catalog omits agents', async () => {
    let reader = fakeReader();
    let memory = createCloudTeamMemory({
      entryPoint: docUrl(ENTRY_ID),
      metadataCatalog: docUrl('catalog-document-000001'),
      readDocument: (id, mime) => id === 'catalog-document-000001' ? Promise.resolve('') : reader.read(id, mime),
    });
    let agents = await memory.agentCards();
    assert.equal(agents.length, 4);
    let orchestrator = agents.find(agent => agent.slug === 'orchestrator');
    assert.equal(orchestrator.resourceGroup, 'implementation');
    assert.equal(orchestrator.description, 'Decomposes and delegates');
    assert.equal('body' in orchestrator, false);
  });

  it('uses a configured agent metadata catalog without opening prompt documents', async () => {
    let memory = createCloudTeamMemory({
      entryPoint: docUrl(ENTRY_ID),
      metadataCatalog: docUrl('catalog-document-000001'),
      readDocument: async id => {
        assert.equal(id, 'catalog-document-000001');
        return ['agents/backend-engineer.md', docUrl('agent-backend-000001'), '---',
          'description: Backend work', 'color: "#2E7D32"', 'resource_group: dev', '---'].join('\n');
      },
    });
    let [agent] = await memory.agentCards();
    assert.equal(agent.slug, 'backend-engineer');
    assert.equal(agent.description, 'Backend work');
    assert.equal(agent.color, '#2E7D32');
    assert.equal(agent.resourceGroup, 'dev');
  });

  it('reads document ids from URLs and bare ids', () => {
    assert.equal(documentId(docUrl('abc-DEF_123456789012345')), 'abc-DEF_123456789012345');
    assert.equal(documentId('abc-DEF_123456789012345'), 'abc-DEF_123456789012345');
    assert.equal(documentId('/Users/someone/team-memory'), null);
  });

  it('maps source paths to documents from links and from a path line followed by its URL', () => {
    let catalog = parseCatalog(ENTRY_MARKDOWN);
    assert.equal(catalog.get('agents/orchestrator.md'), 'agent-orchestrator-00001');
    assert.equal(catalog.get('agents/qa_engineer.md'), 'agent-qa-engineer-000001');
    assert.equal(catalog.get('workspace/demo/context.md'), 'project-context-0000001');
    assert.equal([...catalog.values()].includes('catalog-document-000001'), false);
    assert.equal([...catalog.values()].includes('unrelated-document-0001'), false);
    assert.equal(skillPath(catalog, 'testing-discipline'), 'skills/process/testing-discipline.md');
    assert.equal(skillPath(catalog, 'css-guide'), 'skills/ui/css-guide/SKILL.md');
    assert.equal(skillPath(catalog, 'context'), null);
  });

  it('names a path once per document it stands for and keeps the first document in the catalog', async () => {
    let entry = [
      ENTRY_MARKDOWN,
      `[workspace/demo/context.md](${docUrl('project-context-0000001')})`,
      `[workspace/demo/context.md](${docUrl('project-context-0000002')})`,
    ].join('\n');
    let session = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: async () => entry,
    }).open();
    let paths = await session.paths();
    assert.equal(paths.filter(item => item === 'workspace/demo/context.md').length, 2);
    assert.equal(paths.filter(item => item === 'agents/writer.md').length, 1);
    assert.equal((await session.catalog()).get('workspace/demo/context.md'), 'project-context-0000001');
    assert.deepEqual([...(await session.catalog()).keys()], [...new Set(paths)]);
  });

  it('assembles an agent prompt with frontmatter and inline skills', async () => {
    let reader = fakeReader();
    let memory = createCloudTeamMemory({
      entryPoint: docUrl(ENTRY_ID),
      readDocument: reader.read,
    });
    let agent = await memory.resolveAgent('qa_engineer');
    assert.equal(agent.role, 'executor');
    assert.deepEqual(agent.skills, [
      'testing-discipline',
    ]);
    assert.equal(agent.prompt, '---\nname: testing-discipline\n---\nTest what matters.\n\n---\n\nCheck it. Use nesting.');
    assert.deepEqual(reader.calls[0], [
      ENTRY_ID,
      'text/markdown',
    ]);
    assert.ok(reader.calls.slice(1).every(([, mimeType]) => mimeType === 'text/plain'));
  });

  it('adds the skills of a work stage to the role context from the catalog, and names a missing one', async () => {
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: fakeReader().read,
    });
    let agent = await memory.resolveAgent('orchestrator', {
      stageSkills: [
        'testing-discipline',
      ],
    });
    assert.deepEqual(agent.skills, [
      'testing-discipline',
    ]);
    assert.match(agent.prompt, /^---\nname: testing-discipline\n---\nTest what matters\.\n\n---\n\nYou are the orchestrator\./);
    await assert.rejects(memory.resolveAgent('orchestrator', {
      stageSkills: [
        'agent-orchestration',
      ],
    }), {
      code: 'skill_not_found',
    });
  });

  it('delivers a work stage skill as a body even when it is larger than the whole budget, and links a role skill that does not fit', async () => {
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: fakeReader().read,
    });
    let agent = await memory.resolveAgent('reviewer', {
      stageSkills: [
        'css-guide',
      ],
      budget: {
        left: 5,
      },
    });
    assert.deepEqual(agent.skills, [
      'testing-discipline',
      'css-guide',
    ]);
    assert.deepEqual(agent.linked, [
      'testing-discipline',
    ], 'the stage skill is outside the budget, the role default is not');
    assert.equal(agent.prompt, `Skill "testing-discipline" is over the body budget; read the original: ${docUrl('skill-testing-000000001')}\n\n---\n\nUse nesting.\n\n---\n\nReview it.`);
  });

  it('keeps the prompt order and gives both skills bodies when the budget is ample', async () => {
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: fakeReader().read,
    });
    let agent = await memory.resolveAgent('reviewer', {
      stageSkills: [
        'css-guide',
      ],
      budget: {
        left: Infinity,
      },
    });
    assert.deepEqual(agent.linked, []);
    assert.equal(agent.prompt, '---\nname: testing-discipline\n---\nTest what matters.\n\n---\n\nUse nesting.\n\n---\n\nReview it.');
  });

  it('gives an orchestrator the catalog of the other agents and keeps its group as metadata only', async () => {
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: fakeReader().read,
    });
    let agent = await memory.resolveAgent('orchestrator');
    assert.equal(agent.role, 'orchestrator');
    assert.equal(agent.resourceGroup, 'implementation');
    assert.match(agent.prompt, /^You are the orchestrator\.\n\n\[Available Agents\]\n/);
    assert.match(agent.prompt, /- \*\*qa_engineer\*\* \(executor\): Tests things/);
    assert.match(agent.prompt, /- \*\*writer\*\* \(executor\): Writes/);
    assert.doesNotMatch(agent.prompt, /\*\*orchestrator\*\*/);
    assert.deepEqual(await memory.listAgents(), [
      'orchestrator',
      'qa_engineer',
      'reviewer',
      'writer',
    ]);
  });

  it('caches documents for a while and reads them again after the cache expires', async () => {
    let time = 0;
    let reader = fakeReader();
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: reader.read,
      now: () => time,
      ttlMs: 1000,
    });
    await memory.resolveAgent('qa_engineer');
    let first = reader.calls.length;
    await memory.resolveAgent('qa_engineer');
    assert.equal(reader.calls.length, first);
    time = 1001;
    await memory.resolveAgent('qa_engineer');
    assert.equal(reader.calls.length, first * 2);
  });

  it('names the missing agent or skill', async () => {
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: fakeReader().read,
    });
    await assert.rejects(memory.resolveAgent('ghost'), {
      code: 'agent_not_found',
      message: 'Team Memory has no document for agents/ghost.md.',
    });
    await assert.rejects(memory.resolveAgent('writer'), {
      code: 'skill_not_found',
      message: 'Team Memory has no skill "missing-skill".',
    });
    assert.throws(() => createCloudTeamMemory({
      entryPoint: 'not a document',
      readDocument: fakeReader().read,
    }), {
      code: 'not_configured',
    });
  });

  it('does not keep a failed read in the cache', async () => {
    let failures = 1;
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: async (id, mimeType) => {
        if (failures-- > 0) throw new TeamMemoryError('unavailable', 'Google Drive could not export document');
        return fakeReader().read(id, mimeType);
      },
    });
    await assert.rejects(memory.resolveAgent('orchestrator'), {
      code: 'unavailable',
    });
    assert.equal((await memory.resolveAgent('orchestrator')).slug, 'orchestrator');
  });
});

describe('Team Memory documents through the Google Workspace integration', () => {
  function fakeWorkspace({ responses, drive = 'read', metadata = null }) {
    let requests = [];
    let tokenRequests = [];
    return {
      requests,
      tokenRequests,
      permissions: {
        agents: {
          drive,
        },
      },
      account: {
        async getAccessToken(options) {
          tokenRequests.push(options);
          return `token-${tokenRequests.length}`;
        },
      },
      async fetch(url, init) {
        if (url.includes('?fields=')) {
          let [status, body] = metadata ? metadata.shift() : [200, { version: '1' }];
          return new Response(JSON.stringify(body), { status });
        }
        requests.push([
          url,
          init.headers.Authorization,
        ]);
        let [status, body] = responses.shift();
        return new Response(body, {
          status,
        });
      },
    };
  }

  it('recovers one metadata GET and refuses a transient failure even on a warm cache', async () => {
    let unchanged = [200, { version: '1' }];
    let metadata = [
      unchanged, [500], unchanged,
      unchanged, [500], [503],
      unchanged, [200, { version: '2' }],
    ];
    let workspace = fakeWorkspace({
      metadata,
      responses: [[200, ENTRY_MARKDOWN], [200, 'Initial context'], [200, 'Revised context']],
    });
    let waits = [];
    let memory = createCloudTeamMemory({
      entryPoint: ENTRY_ID,
      readDocument: createWorkspaceDocReader(workspace),
      readRevision: createWorkspaceRevisionReader(workspace, {
        sleep: async ms => { waits.push(ms); },
      }),
    });
    let prepare = () => prepareRunContext({
      args: { stage: 'execute' },
      project: { id: 'demo', name: 'demo' },
      memory,
    });
    let first = await prepare();
    assert.equal(first.refusal, null);
    assert.match(first.runContext, /Initial context/);
    assert.deepEqual(waits, [1000]);
    let failed = await prepare();
    assert.equal(failed.refusal.reason, 'mandatory_context_unavailable');
    assert.equal(failed.refusal.transient, true);
    assert.match(failed.refusal.message, /after 2 attempts: .*metadata.*503/);
    assert.equal(failed.runContext, null);
    assert.deepEqual(waits, [1000, 1000]);
    assert.equal(workspace.requests.length, 2);
    let revised = await prepare();
    assert.match(revised.runContext, /Revised context/);
    assert.equal(workspace.requests.length, 3);
    assert.equal(metadata.length, 0);
    let tokensBeforeRevocation = workspace.tokenRequests.length;
    workspace.permissions.agents.drive = 'none';
    let revoked = await prepare();
    assert.equal(revoked.refusal.transient, false);
    assert.equal(revoked.runContext, null);
    assert.equal(workspace.tokenRequests.length, tokensBeforeRevocation);
  });

  it('never retries quota, missing files, permission refusals or missing revisions', async () => {
    /** @type {[number, RegExp][]} */
    let cases = [[403, /403/], [404, /404/], [429, /quota/], [200, /revision/]];
    for (let [status, reason] of cases) {
      let workspace = fakeWorkspace({ responses: [], metadata: [[status, {}]] });
      let result = await prepareRunContext({
        args: { stage: 'execute' },
        memory: createCloudTeamMemory({
          entryPoint: ENTRY_ID,
          readDocument: createWorkspaceDocReader(workspace),
          readRevision: createWorkspaceRevisionReader(workspace, {
            sleep: async () => assert.fail('unexpected retry'),
          }),
        }),
      });
      assert.equal(result.runContext, null);
      assert.equal(result.refusal.transient, false);
      assert.match(result.refusal.message, reason);
      if (status === 429) assert.match(result.refusal.message, /Wait for Drive quota/);
      assert.equal(workspace.tokenRequests.length, 1);
      assert.equal(workspace.requests.length, 0);
    }
  });

  it('refreshes a rejected credential only once across all metadata attempts', async () => {
    let workspace = fakeWorkspace({ responses: [], metadata: [[401], [500], [401]] });
    let read = createWorkspaceRevisionReader(workspace, { sleep: async () => {} });
    await assert.rejects(read('doc'), { transient: false, message: /401/ });
    assert.deepEqual(workspace.tokenRequests.map(request => request.forceRefresh), [false, true, false]);
  });

  it('bounds metadata transport and body stalls and exhausts exactly one network retry', async () => {
    let attempts = 0;
    let fetch = async (url, { signal }) => {
      attempts++;
      if (attempts === 1) throw new TypeError('fetch failed');
      return {
        ok: true,
        status: 200,
        json: () => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      };
    };
    let workspace = { ...fakeWorkspace({ responses: [] }), fetch };
    let read = createWorkspaceRevisionReader(workspace, { timeoutMs: 20, sleep: async () => {} });
    await assert.rejects(read('doc'), { transient: true, message: /after 2 attempts: .*timeout/i });
    assert.equal(attempts, 2);
  });

  it('exports a document as text with the integration token and retries once after a refused token', async () => {
    let workspace = fakeWorkspace({
      responses: [
        [
          401,
          '{}',
        ],
        [
          200,
          '﻿---\nname: orchestrator\n---\nBody',
        ],
      ],
    });
    let text = await createWorkspaceDocReader(workspace)('doc-id-000000000000001', 'text/plain');
    assert.equal(text, '---\nname: orchestrator\n---\nBody');
    assert.deepEqual(workspace.requests, [
      [
        'https://www.googleapis.com/drive/v3/files/doc-id-000000000000001/export?mimeType=text%2Fplain',
        'Bearer token-1',
      ],
      [
        'https://www.googleapis.com/drive/v3/files/doc-id-000000000000001/export?mimeType=text%2Fplain',
        'Bearer token-2',
      ],
    ]);
    assert.deepEqual(workspace.tokenRequests, [
      {
        forceRefresh: false,
      },
      {
        forceRefresh: true,
      },
    ]);
  });

  it('reports a refused export and a Drive permission of none', async () => {
    let refused = fakeWorkspace({
      responses: [
        [
          404,
          JSON.stringify({
            error: {
              message: 'File not found: doc.',
            },
          }),
        ],
      ],
    });
    await assert.rejects(createWorkspaceDocReader(refused)('doc', 'text/plain'), {
      code: 'unavailable',
      message: 'Google Drive could not export document doc (404): File not found: doc.',
    });
    let none = fakeWorkspace({
      responses: [],
      drive: 'none',
    });
    await assert.rejects(createWorkspaceDocReader(none)('doc', 'text/plain'), {
      code: 'unavailable',
    });
    assert.equal(none.requests.length, 0);
  });

  it('retries a transient Drive failure with bounded backoff, then exports the document', async () => {
    let workspace = fakeWorkspace({
      responses: [
        [500, '{}'],
        [200, 'Body'],
      ],
    });
    let delays = [];
    let text = await createWorkspaceDocReader(workspace, { sleep: async ms => { delays.push(ms); } })('doc', 'text/plain');
    assert.equal(text, 'Body');
    assert.equal(workspace.requests.length, 2);
    assert.deepEqual(delays, [1000]);
  });

  it('names the transient cause once the retries are used up', async () => {
    let workspace = fakeWorkspace({
      responses: [
        [500, '{}'],
        [500, '{}'],
        [503, '{}'],
      ],
    });
    let delays = [];
    await assert.rejects(createWorkspaceDocReader(workspace, { sleep: async ms => { delays.push(ms); } })('doc', 'text/plain'), error => {
      assert.ok(error instanceof TeamMemoryError);
      assert.equal(error.code, 'unavailable');
      assert.equal(error.transient, true);
      assert.match(error.message, /transient error after 3 attempts: Google Drive could not export document doc \(503\)/);
      return true;
    });
    assert.equal(workspace.requests.length, 3);
    assert.deepEqual(delays, [1000, 3000]);
  });

  it('does not retry a refused export, and retries a Drive that does not answer', async () => {
    let refused = fakeWorkspace({
      responses: [
        [403, JSON.stringify({ error: { message: 'Denied.' } })],
      ],
    });
    await assert.rejects(createWorkspaceDocReader(refused, { sleep: async () => {} })('doc', 'text/plain'), error => {
      assert.ok(error instanceof TeamMemoryError);
      assert.equal(error.transient, false);
      assert.equal(error.message, 'Google Drive could not export document doc (403): Denied.');
      return true;
    });
    assert.equal(refused.requests.length, 1);

    let unreachable = {
      permissions: { agents: { drive: 'read' } },
      account: { getAccessToken: async () => 'token' },
      fetch: async () => { throw new TypeError('fetch failed'); },
    };
    await assert.rejects(createWorkspaceDocReader(unreachable, { sleep: async () => {}, backoffMs: [0] })('doc', 'text/plain'), error => {
      assert.ok(error instanceof TeamMemoryError);
      assert.equal(error.transient, true);
      assert.equal(error.message, 'Google Drive export of document doc failed with a transient error after 2 attempts: Google Drive could not be reached for document doc: fetch failed');
      return true;
    });
  });

  it('treats an export that never answers, or stalls in its body, as transient once the request timeout passes', async () => {
    let hangingUntilAborted = (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
    let stalledBody = {
      status: 200,
      ok: true,
      text: (signal) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
    };
    let calls = [];
    let never = {
      permissions: { agents: { drive: 'read' } },
      account: { getAccessToken: async () => 'token' },
      fetch: async (url, init) => {
        calls.push(init.signal);
        return hangingUntilAborted(url, init);
      },
    };
    await assert.rejects(createWorkspaceDocReader(never, { sleep: async () => {}, backoffMs: [0], timeoutMs: 20 })('doc', 'text/plain'), error => {
      assert.ok(error instanceof TeamMemoryError);
      assert.equal(error.transient, true);
      assert.equal(calls.length, 2);
      assert.match(error.message, /after 2 attempts: Google Drive could not be reached for document doc: /);
      return true;
    });
    let stalls = {
      permissions: { agents: { drive: 'read' } },
      account: { getAccessToken: async () => 'token' },
      fetch: async (url, init) => ({ ...stalledBody, text: () => stalledBody.text(init.signal) }),
    };
    await assert.rejects(createWorkspaceDocReader(stalls, { sleep: async () => {}, backoffMs: [], timeoutMs: 20 })('doc', 'text/plain'), error => {
      assert.ok(error instanceof TeamMemoryError);
      assert.equal(error.transient, true);
      assert.match(error.message, /could not be reached for document doc/);
      return true;
    });
  });

  it('is off without an entry point and explains a missing Google Workspace plugin', async () => {
    let services = createServiceRegistry();
    assert.equal(cloudTeamMemory({
      config: {
        agentPortal: {
          teamMemoryRoot: '/somewhere',
        },
      },
      services,
    }), null);
    assert.equal(await teamMemoryAgentPrompt('orchestrator', {
      config: {},
      services,
    }), null);
    await assert.rejects(teamMemoryAgentPrompt('orchestrator', {
      config: {
        agentPortal: {
          teamMemory: {
            entryPoint: ENTRY_ID,
          },
        },
      },
      services,
    }), {
      code: 'unavailable',
      message: /google-workspace plugin is not running/,
    });
  });

  it('resolves agents through the plugin service and names the gap when Google refuses', async () => {
    let services = createServiceRegistry();
    let config = {
      agentPortal: {
        teamMemory: {
          entryPoint: docUrl(ENTRY_ID),
        },
      },
    };
    let workspace = fakeWorkspace({
      responses: [
        [
          200,
          ENTRY_MARKDOWN,
        ],
        [
          200,
          DOCUMENTS['agent-writer-0000000001'],
        ],
        [
          200,
          DOCUMENTS['agent-qa-engineer-000001'],
        ],
        [
          403,
          JSON.stringify({
            error: {
              message: 'The caller does not have permission',
            },
          }),
        ],
      ],
    });
    services.provide('googleWorkspace', workspace);
    await assert.rejects(teamMemoryAgentPrompt('writer', {
      config,
      services,
    }), {
      code: 'skill_not_found',
      message: 'Agent \'writer\' could not be resolved from Team Memory in Google Workspace. Team Memory has no skill "missing-skill".',
    });
    await assert.rejects(teamMemoryAgentPrompt('qa_engineer', {
      config,
      services,
    }), {
      code: 'unavailable',
      message: /^Agent 'qa_engineer' could not be resolved from Team Memory in Google Workspace\. Google Drive could not export document skill-testing-000000001 \(403\)/,
    });
  });
});
