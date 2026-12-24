import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_ROUTE_META, createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { callerRoute, createAgentScope, LINKED_FILE_TOOLS, normalizeAgentScope, trackerSpreadsheetIds } from '../../src/node/google-workspace/agent-scope.js';
import { createRouteAccessCheck } from '../../src/node/google-workspace/route-access.js';

const TRACKER = 'tracker-sheet-0000000001';
const TEAM_FOLDER = 'team-memory-folder-0001';
const CORE_DOC = 'core-context-doc-000001';
const PROJECT_DOC = 'project-notes-doc-000001';
const OTHER_DOC = 'private-notes-doc-000001';

const TOOLS = {
  docs: [
    {
      name: 'read_doc',
      annotations: {
        readOnlyHint: true,
      },
    },
    {
      name: 'update_doc',
      annotations: {
        readOnlyHint: false,
      },
    },
  ],
  drive: [
    {
      name: 'search_files',
      annotations: {
        readOnlyHint: true,
      },
    },
    {
      name: 'read_file_content',
      annotations: {
        readOnlyHint: true,
      },
    },
    ...LINKED_FILE_TOOLS.map(name => ({
      name,
      annotations: {
        readOnlyHint: true,
      },
    })),
  ],
  sheets: [
    {
      name: 'get_values',
      annotations: {
        readOnlyHint: true,
      },
    },
  ],
};

const PARENTS = {
  [CORE_DOC]: [TEAM_FOLDER],
  [PROJECT_DOC]: ['project-folder-00000001'],
  'project-folder-00000001': [TEAM_FOLDER],
  [OTHER_DOC]: ['someone-else-folder-0001'],
  [TRACKER]: [TEAM_FOLDER],
};

/**
 * A google-workspace service whose remote MCP servers are stubs: every forwarded call is recorded, a write
 * bumps the document revision, nothing reaches Google.
 */
function stubService({ levels = { docs: 'write', drive: 'read', sheets: 'read' } } = {}) {
  let calls = [];
  let revisions = {
    [CORE_DOC]: '7',
    [PROJECT_DOC]: '3',
  };
  return {
    calls,
    revisions,
    permissions: {
      agents: levels,
    },
    account: {
      status: () => ({
        signedIn: true,
      }),
    },
    client(consumer, product) {
      let allowed = () => TOOLS[product].filter(tool => levels[product] === 'write' || (levels[product] === 'read' && tool.annotations.readOnlyHint));
      return {
        async listTools() {
          return allowed();
        },
        async callToolRaw(name, args) {
          if (!allowed().some(tool => tool.name === name)) throw new Error(`permission_denied ${name}`);
          calls.push({
            consumer,
            product,
            name,
            args,
          });
          if (name === 'update_doc') revisions[args.documentId] = String(Number(revisions[args.documentId]) + 1);
          if (name === 'search_files') {
            return {
              structuredContent: {
                files: [
                  {
                    id: CORE_DOC,
                    parents: [TEAM_FOLDER],
                  },
                  {
                    id: TRACKER,
                    parents: [TEAM_FOLDER],
                  },
                  {
                    id: OTHER_DOC,
                    parents: ['someone-else-folder-0001'],
                  },
                ],
              },
              content: [],
            };
          }
          return {
            content: [
              {
                type: 'text',
                text: `${name} ok`,
              },
            ],
          };
        },
        async callTool(name, args) {
          return (await this.callToolRaw(name, args)).content[0].text;
        },
      };
    },
  };
}

function scopeFor(service, config) {
  return createAgentScope({
    scope: normalizeAgentScope(config, {
      trackerIds: trackerSpreadsheetIds({
        plugins: {
          'tracker-queue': {
            source: {
              spreadsheetId: TRACKER,
            },
          },
        },
      }),
    }),
    parentsOf: async id => PARENTS[id] ?? [],
    fileOf: async id => ({
      parents: PARENTS[id],
      mimeType: 'application/pdf',
    }),
    revisionOf: async id => service.revisions[id] ?? null,
  });
}

const SCOPE_CONFIG = {
  enabled: true,
  allow: {
    folders: [TEAM_FOLDER],
  },
  roles: {
    'docs-writer': {
      write: ['docs'],
    },
  },
  projects: {
    'project-b': {
      write: [],
    },
  },
};

function route(role, projectId = 'project-a', stage = 'execute') {
  return {
    verified: true,
    taskId: 'task-1',
    role,
    stage,
    projectId,
  };
}

async function call(server, name, args, callerRouteValue) {
  return server.request('tools/call', {
    name,
    arguments: args,
    _meta: {
      [AGENT_ROUTE_META]: callerRouteValue,
    },
  });
}

describe('per-route scope of the agents\' Google tools (stubbed hub calls)', () => {
  it('checks Team Memory read access per route without a model call', async () => {
    let service = stubService();
    let check = createRouteAccessCheck({
      service,
      scope: scopeFor(service, SCOPE_CONFIG),
    });
    let documents = [
      {
        path: 'contexts/global/core.md',
        id: CORE_DOC,
      },
      {
        path: 'workspace/demo/context.md',
        id: PROJECT_DOC,
      },
      {
        path: 'outside/notes.md',
        id: OTHER_DOC,
      },
    ];
    for (let role of ['orchestrator', 'developer', 'researcher', 'reviewer', 'auditor', 'peer-reviewer']) {
      let result = await check(route(role), documents);
      assert.equal(result.docsRead, true, role);
      assert.deepEqual(result.documents.map(item => item.read), [true, true, false], role);
      assert.match(result.documents[2].reason, /outside its allowed files and folders/);
    }
    let unverified = await check({
      verified: false,
    }, documents.slice(0, 1));
    assert.equal(unverified.documents[0].read, true, 'a caller without a task secret reads within the default scope');
    assert.equal(service.calls.length, 0, 'the check lists tools and decides; it reads no document');

    let noDocs = createRouteAccessCheck({
      service: stubService({
        levels: {
          docs: 'none',
          drive: 'read',
          sheets: 'none',
        },
      }),
      scope: scopeFor(service, SCOPE_CONFIG),
    });
    let refused = await noDocs(route('developer'), documents.slice(0, 1));
    assert.equal(refused.docsRead, false);
    assert.match(refused.documents[0].reason, /no Google Docs read tool/);
  });

  it('restricts writes by role and project, guards them by revision and reads them back', async () => {
    let service = stubService();
    let scope = scopeFor(service, SCOPE_CONFIG);
    let readBacks = [];
    let server = createAgentServer(service, 'docs', {
      scope,
      readBack: async (id) => {
        readBacks.push(id);
        return `text of ${id} at ${service.revisions[id]}`;
      },
    });
    let listed = (await server.request('tools/list')).tools.find(tool => tool.name === 'google_docs_update_doc');
    assert.ok(listed.inputSchema.properties.expectedRevision, 'writers see the revision argument');

    let developer = await call(server, 'google_docs_update_doc', {
      documentId: PROJECT_DOC,
      expectedRevision: '3',
    }, route('developer'));
    assert.equal(developer.isError, true);
    assert.equal(developer.structuredContent.refused, 'write_not_granted');

    let otherProject = await call(server, 'google_docs_update_doc', {
      documentId: PROJECT_DOC,
      expectedRevision: '3',
    }, route('docs-writer', 'project-b'));
    assert.equal(otherProject.structuredContent.refused, 'write_not_granted', 'the project narrows the role grant');

    let unverified = await call(server, 'google_docs_update_doc', {
      documentId: PROJECT_DOC,
      expectedRevision: '3',
    }, null);
    assert.equal(unverified.structuredContent.refused, 'write_not_granted');

    let noRevision = await call(server, 'google_docs_update_doc', {
      documentId: PROJECT_DOC,
    }, route('docs-writer'));
    assert.equal(noRevision.structuredContent.refused, 'revision_required');
    assert.match(noRevision.content[0].text, /expectedRevision: "3"/);

    let stale = await call(server, 'google_docs_update_doc', {
      documentId: PROJECT_DOC,
      expectedRevision: '2',
    }, route('docs-writer'));
    assert.equal(stale.structuredContent.refused, 'stale_revision');
    assert.equal(service.calls.length, 0, 'no refused write reached the Workspace server');

    let written = await call(server, 'google_docs_update_doc', {
      documentId: PROJECT_DOC,
      expectedRevision: '3',
      text: 'new paragraph',
    }, route('docs-writer'));
    assert.equal(written.isError, undefined);
    assert.deepEqual(written.structuredContent.writeGuard, {
      fileId: PROJECT_DOC,
      before: '3',
      after: '4',
      confirmed: true,
    });
    assert.deepEqual(service.calls.map(item => [item.name, item.args.documentId, 'expectedRevision' in item.args]), [
      [
        'update_doc',
        PROJECT_DOC,
        false,
      ],
    ]);
    assert.deepEqual(readBacks, [PROJECT_DOC]);

    let outside = await call(server, 'google_docs_update_doc', {
      documentId: OTHER_DOC,
      expectedRevision: '1',
    }, route('docs-writer'));
    assert.equal(outside.structuredContent.refused, 'outside_scope');
  });

  it('denies the task tracker to every agent route, also in listings, and leaves the queue its access', async () => {
    let service = stubService();
    let scope = scopeFor(service, SCOPE_CONFIG);
    let sheets = createAgentServer(service, 'sheets', {
      scope,
    });
    let drive = createAgentServer(service, 'drive', {
      scope,
    });
    for (let caller of [route('orchestrator'), route('developer'), route('peer-reviewer', null, 'consult'), null]) {
      let read = await call(sheets, 'google_sheets_get_values', {
        spreadsheetId: TRACKER,
        range: 'A1:Z',
      }, caller);
      assert.equal(read.structuredContent.refused, 'file_denied');
      let content = await call(drive, 'google_drive_read_file_content', {
        fileId: TRACKER,
      }, caller);
      assert.equal(content.structuredContent.refused, 'file_denied');
    }
    let listing = await call(drive, 'google_drive_search_files', {
      query: 'title contains \'Tracker\'',
    }, route('developer'));
    assert.deepEqual(listing.structuredContent.files.map(file => file.id), [CORE_DOC]);
    assert.match(listing.content.at(-1).text, /2 file\(s\) outside this route's scope/);
    assert.equal(service.calls.filter(item => item.args.spreadsheetId === TRACKER || item.args.fileId === TRACKER).length, 0);

    let queue = await service.client('queue', 'sheets').callToolRaw('get_values', {
      spreadsheetId: TRACKER,
    });
    assert.equal(queue.content[0].text, 'get_values ok', 'the intake and reporting path is not an agent route');
  });

  it('denies the tracker to working roles while the scope is off and changes nothing for the others', async () => {
    let service = stubService();
    let scope = scopeFor(service, {});
    assert.equal(scope.enabled, false);
    let sheets = createAgentServer(service, 'sheets', {
      scope,
    });
    for (let caller of [route('auditor', null, 'audit'), route('peer-reviewer', null, 'consult'), route('developer', null, null), null]) {
      let read = await call(sheets, 'google_sheets_get_values', {
        spreadsheetId: TRACKER,
      }, caller);
      assert.equal(read.content[0].text, 'get_values ok');
    }
    let denied = await call(sheets, 'google_sheets_get_values', {
      spreadsheetId: TRACKER,
    }, route('developer'));
    assert.equal(denied.structuredContent.refused, 'file_denied');
    let search = await call(createAgentServer(service, 'drive', {
      scope,
    }), 'google_drive_search_files', {}, route('developer'));
    assert.deepEqual(search.structuredContent.files.map(file => file.id), [CORE_DOC, OTHER_DOC]);
    let listed = (await createAgentServer(service, 'docs', {
      scope,
    }).request('tools/list')).tools.find(tool => tool.name === 'google_docs_update_doc');
    assert.equal(listed.inputSchema, undefined);
  });

  it('refuses every file, search and list of a working role while an enabled scope has nothing in it', async () => {
    let service = stubService();
    let scope = scopeFor(service, {
      enabled: true,
    });
    let docs = createAgentServer(service, 'docs', {
      scope,
    });
    let drive = createAgentServer(service, 'drive', {
      scope,
    });
    let read = caller => call(docs, 'google_docs_read_doc', {
      documentId: OTHER_DOC,
    }, caller);
    let search = caller => call(drive, 'google_drive_search_files', {}, caller);
    for (let stage of ['orchestrate', 'execute', 'design']) {
      let caller = route('developer', null, stage);
      for (let result of [await read(caller), await search(caller)]) {
        assert.equal(result.structuredContent.refused, 'empty_scope', stage);
        assert.match(result.content[0].text, /^\[Portal scope\]/);
      }
    }
    assert.equal(service.calls.length, 0);
    for (let caller of [route('auditor', null, 'audit'), route('peer-reviewer', null, 'consult')]) {
      assert.equal((await read(caller)).content[0].text, 'read_doc ok');
      assert.deepEqual((await search(caller)).structuredContent.files.map(file => file.id), [CORE_DOC, OTHER_DOC]);
    }
  });

  it('gives metadata and download of a working role the files linked in its task only, with the scope on or off', async () => {
    for (let config of [SCOPE_CONFIG, {}]) {
      let service = stubService();
      let scope = scopeFor(service, config);
      let drive = createAgentServer(service, 'drive', {
        scope,
      });
      let linked = {
        ...route('developer'),
        taskFiles: [OTHER_DOC, TRACKER, CORE_DOC],
        releasedFiles: [OTHER_DOC, TRACKER],
      };
      for (let tool of LINKED_FILE_TOOLS.map(name => `google_drive_${name}`)) {
        let refusalOf = async (args, caller) => (await call(drive, tool, args, caller)).structuredContent?.refused;
        assert.equal(await refusalOf({ fileId: OTHER_DOC }, linked), undefined, 'the linked file');
        assert.equal(await refusalOf({ fileId: CORE_DOC }, linked), 'not_linked', 'a configured file, linked without a trusted source');
        assert.equal(await refusalOf({ fileId: OTHER_DOC, parentId: CORE_DOC }, linked), 'unknown_argument');
        assert.equal(await refusalOf({ fileId: OTHER_DOC, fileIds: [CORE_DOC] }, linked), 'unknown_argument');
        assert.equal(await refusalOf({ fileId: OTHER_DOC, resourceKey: 'key' }, linked), 'unknown_argument');
        assert.equal(await refusalOf({}, linked), 'not_linked');
        assert.equal(await refusalOf({ fileId: TRACKER }, linked), 'file_denied');
        assert.equal(await refusalOf({ fileId: OTHER_DOC }, route('developer')), 'nothing_linked', 'the file of another task');
        assert.equal(await refusalOf({ fileId: CORE_DOC }, route('auditor', null, 'audit')), undefined, 'an audit keeps its path');
      }
      let content = await call(drive, 'google_drive_read_file_content', {
        fileId: CORE_DOC,
      }, linked);
      assert.equal(content.content[0].text, 'read_file_content ok', 'a configured document stays readable');
    }
  });

  it('takes the caller route from the verified task binding, never from the arguments', () => {
    let graph = new Map([
      [
        'tasks/task-9',
        {
          projectId: 'project-a',
          workflowRunId: 'run-9',
        },
      ],
      [
        'workflowRuns/run-9',
        {
          routing: {
            stage: 'audit',
          },
        },
      ],
    ]);
    let stateGraph = {
      get: key => graph.get(key) ?? null,
    };
    assert.deepEqual(callerRoute({
      verifiedSlug: 'code-reviewer',
      verifiedTaskId: 'task-9',
    }, stateGraph), {
      verified: true,
      taskId: 'task-9',
      role: 'code-reviewer',
      stage: 'audit',
      projectId: 'project-a',
      taskFiles: [],
      releasedFiles: [],
    });
    assert.equal(callerRoute({}, stateGraph).verified, false);
  });

  it('lets a task open the Google files its card links to, and no other task; the tracker stays denied', async () => {
    let graph = new Map([
      [
        'tasks/task-linked',
        {
          projectId: 'project-a',
          workflowCardId: 'card-linked',
        },
      ],
      [
        'workflowCards/card-linked',
        {
          title: 'Summarize the brief',
          body: `Read https://docs.google.com/document/d/${OTHER_DOC}/edit and update the tracker https://docs.google.com/spreadsheets/d/${TRACKER}/edit`,
          acceptanceCriteria: [],
        },
      ],
      [
        'tasks/task-other',
        {
          projectId: 'project-a',
        },
      ],
    ]);
    let stateGraph = {
      get: key => graph.get(key) ?? null,
    };
    let linked = callerRoute({
      verifiedSlug: 'researcher',
      verifiedTaskId: 'task-linked',
    }, stateGraph);
    assert.deepEqual(linked.taskFiles, [OTHER_DOC, TRACKER]);
    assert.deepEqual(linked.releasedFiles, [], 'read only: the card says nothing of the source of its links');
    let service = stubService();
    let scope = scopeFor(service, SCOPE_CONFIG);
    let docs = createAgentServer(service, 'docs', {
      scope,
    });
    let sheets = createAgentServer(service, 'sheets', {
      scope,
    });
    let read = await call(docs, 'google_docs_read_doc', {
      documentId: OTHER_DOC,
    }, linked);
    assert.equal(read.content[0].text, 'read_doc ok', 'the task reads the file its card links to');
    let other = await call(docs, 'google_docs_read_doc', {
      documentId: OTHER_DOC,
    }, callerRoute({
      verifiedSlug: 'researcher',
      verifiedTaskId: 'task-other',
    }, stateGraph));
    assert.equal(other.structuredContent.refused, 'outside_scope', 'another task of the same role does not');
    let tracker = await call(sheets, 'google_sheets_get_values', {
      spreadsheetId: TRACKER,
    }, linked);
    assert.equal(tracker.structuredContent.refused, 'file_denied', 'a linked tracker stays with the intake and reporting path');
    let write = await call(docs, 'google_docs_update_doc', {
      documentId: OTHER_DOC,
      expectedRevision: '1',
    }, linked);
    assert.equal(write.structuredContent.refused, 'write_not_granted', 'a link grants reading, not writing');
  });

  it('lets consultants and native sub-agents read Team Memory within the default scope and nothing else', async () => {
    let service = stubService();
    let scope = scopeFor(service, SCOPE_CONFIG);
    let docs = createAgentServer(service, 'docs', {
      scope,
    });
    // A consultation runs on the consult stage; a native sub-agent calls through its parent run's session.
    let consultant = route('peer-reviewer', 'project-a', 'consult');
    let subagentOfExecutor = route('backend-engineer', 'project-a', 'execute');
    for (let caller of [consultant, subagentOfExecutor, { verified: false }]) {
      let core = await call(docs, 'google_docs_read_doc', {
        documentId: CORE_DOC,
      }, caller);
      assert.equal(core.content[0].text, 'read_doc ok');
      let outside = await call(docs, 'google_docs_read_doc', {
        documentId: OTHER_DOC,
      }, caller);
      assert.equal(outside.structuredContent.refused, 'outside_scope');
      let write = await call(docs, 'google_docs_update_doc', {
        documentId: CORE_DOC,
        expectedRevision: '7',
      }, caller);
      assert.equal(write.structuredContent.refused, 'write_not_granted');
    }
  });
});
