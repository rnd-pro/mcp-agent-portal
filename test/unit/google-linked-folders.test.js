import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_ROUTE_META, createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { callerRoute, createAgentScope, normalizeAgentScope } from '../../src/node/google-workspace/agent-scope.js';
import { sourcedFolders, trustedLinks, withLinkedFiles } from '../../src/node/google-workspace/linked-files.js';
import { WorkspaceMcpError } from '../../src/node/google-workspace/mcp-client.js';
import { resolveTaskScope } from '../../src/node/google-workspace/task-scope.js';
import { deriveToolRecord } from '../../src/node/resource-policy/tool-record.js';
import { consultationScope, taskScopeOf } from '../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { GOOGLE_TOOLS } from './fixtures/google-workspace-tools.js';

const FOLDER = 'linked-folder-0000000001';
const SUBFOLDER = 'linked-subfolder-00000001';
const OTHER_FOLDER = 'unlinked-folder-000000001';
const CONFIGURED = 'configured-folder-0000001';
const CONFIGURED_SUB = 'configured-sub-0000000001';
const FILE = 'file-inside-folder-000001';
const DEEP_FILE = 'file-two-levels-below-001';
const DENIED = 'denied-file-inside-000001';
const SHORTCUT = 'shortcut-inside-000000001';
const TARGET = 'target-of-shortcut-000001';
const CONFIGURED_DEEP = 'configured-deep-file-0001';
const ORPHAN = 'file-without-parents-0001';
const PDF = 'application/pdf';
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const SHORTCUT_TYPE = 'application/vnd.google-apps.shortcut';
const READS = [
  'read_file_content',
  'get_file_metadata',
  'download_file_content',
];
const AGENT_SCOPE = {
  enabled: true,
  revisionGuard: false,
  deny: {
    files: [DENIED],
  },
  allow: {
    folders: [CONFIGURED],
  },
  roles: {
    developer: {
      write: ['drive'],
    },
  },
};

let drive;
let calls;
let unreadable;
let requested;
let cards;
let searchFails;
let toolsOf;

function fileAt(parent, mimeType = PDF) {
  return {
    parents: [parent],
    mimeType,
  };
}

const service = {
  account: {
    status: () => ({
      signedIn: true,
    }),
  },
  client: (consumer, product) => ({
    listTools: async () => toolsOf(product),
    async callToolRaw(name, args) {
      calls.push({
        name,
        args,
      });
      if (name === 'search_files' && searchFails) throw searchFails;
      if (name !== 'search_files') {
        return {
          content: [
            {
              type: 'text',
              text: `${name} ok`,
            },
          ],
        };
      }
      return {
        structuredContent: {
          files: Object.entries(drive).map(([id, { parents, mimeType }]) => ({
            id,
            title: `Name of ${id}`,
            parentId: parents?.[0],
            mimeType,
            fileSize: '12',
            contentSnippet: 'text of the file',
          })),
          nextPageToken: 'page-2',
        },
        content: [],
      };
    },
  }),
};

function hub(config = AGENT_SCOPE, product = 'drive') {
  let fileOf = async (id) => {
    requested.push(id);
    if (unreadable.has(id)) throw new Error(`404 ${id}`);
    return drive[id] ?? {};
  };
  let scope = createAgentScope({
    scope: normalizeAgentScope(config),
    parentsOf: async id => (await fileOf(id)).parents ?? [],
    fileOf,
    revisionOf: async () => '1',
  });
  return createAgentServer(service, product, {
    scope,
  });
}

function folderLink(id) {
  return `https://drive.google.com/drive/folders/${id}`;
}

// `recorded: false` is a card whose links have a trusted source by its origin alone.
function scopeOf({ links = [FOLDER], trusted = links, recorded = true, config = AGENT_SCOPE, ...run } = {}) {
  let card = {
    id: `card-${cards.size + 1}`,
    title: 'Summarize the material',
    body: links.map(folderLink).join('\n'),
    metadata: {
      callerStamps: {
        releasedFiles: trusted,
        ...(recorded ? {
          sourcedFolders: trusted,
        } : {}),
      },
    },
  };
  cards.set(`workflowCards/${card.id}`, card);
  return resolveTaskScope({
    config: {
      plugins: {
        'google-workspace': {
          agentScope: config,
        },
      },
    },
    role: 'developer',
    stage: 'execute',
    working: true,
    workItem: {
      ...card,
      linkedFiles: trustedLinks(card, () => null),
    },
    ...run,
  });
}

function routeOf(scope) {
  return callerRoute({
    verifiedSlug: 'developer',
    verifiedTaskId: 'task-1',
    verifiedScope: scope,
  }, cards);
}

async function call(server, tool, args, route, product = 'drive') {
  let result = await server.request('tools/call', {
    name: `google_${product}_${tool}`,
    arguments: args,
    _meta: {
      [AGENT_ROUTE_META]: route,
    },
  });
  return {
    refused: result.structuredContent?.refused ?? null,
    text: result.content?.[0]?.text ?? '',
    value: result.structuredContent,
  };
}

async function reads(server, fileId, route) {
  let reasons = [];
  for (let tool of READS) reasons.push((await call(server, tool, { fileId }, route)).refused);
  return reasons;
}

describe('Google folders linked in a task', () => {
  beforeEach(() => {
    calls = [];
    unreadable = new Set();
    requested = [];
    cards = new Map();
    searchFails = null;
    toolsOf = product => GOOGLE_TOOLS[product];
    drive = {
      [FILE]: fileAt(FOLDER),
      [DENIED]: fileAt(FOLDER),
      [SUBFOLDER]: fileAt(FOLDER, FOLDER_TYPE),
      [SHORTCUT]: fileAt(FOLDER, SHORTCUT_TYPE),
      [DEEP_FILE]: fileAt(SUBFOLDER),
      [TARGET]: fileAt(OTHER_FOLDER),
      [FOLDER]: fileAt(OTHER_FOLDER, FOLDER_TYPE),
      [CONFIGURED_SUB]: fileAt(CONFIGURED, FOLDER_TYPE),
      [CONFIGURED_DEEP]: fileAt(CONFIGURED_SUB),
      [ORPHAN]: {
        mimeType: PDF,
      },
    };
  });

  it('releases the files directly inside a folder with a trusted link for reading, metadata and download', async () => {
    assert.deepEqual(await reads(hub(), FILE, routeOf(scopeOf())), [null, null, null]);
    assert.deepEqual(calls.map(item => item.name), READS);
    assert.deepEqual(await reads(hub({}), FILE, routeOf(scopeOf({ config: {} }))), [null, null, null], 'with the scope off');
  });

  it('refuses files of a subfolder, the subfolder, shortcuts and their targets, and says what would allow them', async () => {
    let server = hub();
    let route = routeOf(scopeOf());
    assert.deepEqual(await reads(server, DEEP_FILE, route), ['outside_scope', 'not_linked', 'not_linked']);
    assert.deepEqual(await reads(server, TARGET, route), ['outside_scope', 'not_linked', 'not_linked']);
    assert.deepEqual(await reads(server, SUBFOLDER, route), ['not_a_file', 'not_a_file', 'not_a_file']);
    assert.deepEqual(await reads(server, SHORTCUT, route), ['not_a_file', 'not_a_file', 'not_a_file']);
    for (let tool of READS) {
      assert.match((await call(server, tool, { fileId: DEEP_FILE }, route)).text, /must link the file itself or the folder it lies directly in.*remove it and add it again/);
    }
    assert.equal(calls.length, 0);
  });

  it('reads the place of a file again at each call', async () => {
    let server = hub();
    let route = routeOf(scopeOf());
    assert.deepEqual(await reads(server, FILE, route), [null, null, null]);
    drive[FILE] = fileAt(OTHER_FOLDER);
    assert.deepEqual(await reads(server, FILE, route), ['outside_scope', 'not_linked', 'not_linked']);
    drive[FILE] = fileAt(FOLDER);
    assert.deepEqual(await reads(server, FILE, route), [null, null, null]);
  });

  it('refuses a file whose parents or type cannot be read', async () => {
    let server = hub();
    let route = routeOf(scopeOf());
    unreadable.add(FILE);
    drive[TARGET] = {
      parents: [FOLDER],
    };
    for (let id of [FILE, ORPHAN, TARGET]) {
      assert.deepEqual(await reads(server, id, route), ['parents_unreadable', 'parents_unreadable', 'parents_unreadable']);
    }
    assert.equal(calls.length, 0);
  });

  it('releases nothing for a folder link without a trusted source', async () => {
    let server = hub();
    let route = routeOf(scopeOf({ trusted: [] }));
    assert.deepEqual(await reads(server, FILE, route), ['outside_scope', 'nothing_linked', 'nothing_linked']);
    assert.equal((await call(server, 'list_folder', { folderId: FOLDER }, route)).refused, 'nothing_linked');
    let mixed = routeOf(scopeOf({ links: [FOLDER, OTHER_FOLDER], trusted: [OTHER_FOLDER] }));
    assert.deepEqual(await reads(server, FILE, mixed), ['outside_scope', 'not_linked', 'not_linked']);
    assert.equal((await call(server, 'list_folder', { folderId: FOLDER }, mixed)).refused, 'not_linked');
    assert.equal(calls.length, 0);
  });

  it('keeps a denied file denied, also when its folder is linked or the folder is denied later', async () => {
    let route = routeOf(scopeOf());
    assert.deepEqual(await reads(hub(), DENIED, route), ['file_denied', 'file_denied', 'file_denied']);
    let later = hub({
      ...AGENT_SCOPE,
      deny: {
        files: [FOLDER],
      },
    });
    assert.deepEqual(await reads(later, FILE, route), ['outside_scope', 'nothing_linked', 'nothing_linked']);
  });

  it('counts a subfolder that is linked itself', async () => {
    let server = hub();
    let route = routeOf(scopeOf({ links: [SUBFOLDER] }));
    assert.deepEqual(await reads(server, DEEP_FILE, route), [null, null, null]);
    assert.deepEqual(await reads(server, FILE, route), ['outside_scope', 'not_linked', 'not_linked']);
    assert.deepEqual((await call(server, 'list_folder', { folderId: SUBFOLDER }, route)).value.files.map(file => file.id), [DEEP_FILE]);
  });

  it('lists the files directly inside with a query of its own', async () => {
    let server = hub();
    let route = routeOf(scopeOf());
    let listing = await call(server, 'list_folder', { folderId: FOLDER, pageToken: 'page-1' }, route);
    assert.deepEqual(listing.value, {
      folderId: FOLDER,
      files: [
        {
          id: FILE,
          name: `Name of ${FILE}`,
          type: PDF,
          size: '12',
        },
      ],
      leftOut: Object.keys(drive).length - 1,
      nextPageToken: 'page-2',
    });
    assert.deepEqual(JSON.parse(listing.text), listing.value);
    assert.deepEqual(calls, [
      {
        name: 'search_files',
        args: {
          query: `parentId = '${FOLDER}'`,
          pageSize: 100,
          excludeContentSnippets: true,
          pageToken: 'page-1',
        },
      },
    ]);
    assert.equal((await call(server, 'list_folder', { folderId: FOLDER, query: 'title contains \'x\'' }, route)).refused, 'unknown_argument');
    assert.equal((await call(server, 'list_folder', { folderId: SUBFOLDER }, route)).refused, 'not_linked');
    assert.equal((await call(server, 'list_folder', {}, route)).refused, 'not_linked');
    assert.equal(calls.length, 1);
  });

  it('gives a free search nothing of a linked folder', async () => {
    let found = await call(hub(), 'search_files', { query: 'title contains \'Name\'' }, routeOf(scopeOf()));
    assert.deepEqual(found.value.files.map(file => file.id), [FOLDER, CONFIGURED_SUB], 'the linked id itself and the configured folder');
  });

  it('gives a linked folder no write, although the role may write', async () => {
    let server = hub();
    let route = routeOf(scopeOf({ links: [FOLDER, TARGET] }));
    let refusal = async (tool, args) => (await call(server, tool, args, route)).refused;
    assert.equal(await refusal('update_file', { fileId: FILE }), 'outside_scope');
    assert.equal(await refusal('share_file', { fileId: FILE }), 'outside_scope');
    assert.equal(await refusal('share_file', { fileId: FOLDER, role: 'reader' }), 'linked_folder_write');
    unreadable.add(FOLDER);
    assert.equal(await refusal('create_file', { parentId: FOLDER }), 'linked_folder_write');
    let unknown = await call(server, 'update_file', { fileId: FOLDER }, route);
    assert.equal(unknown.refused, 'type_unreadable');
    assert.match(unknown.text, /did not say whether it is a folder/);
    assert.equal(calls.length, 0);
    assert.equal(await refusal('update_file', { fileId: TARGET }), null, 'a file that is linked itself');
    assert.equal(await refusal('create_file', { parentId: CONFIGURED }), null);
  });

  it('leaves folders the owner configured as they were, also when the task links to one or to a subfolder', async () => {
    let server = hub();
    for (let links of [[], [CONFIGURED], [CONFIGURED_SUB]]) {
      let route = routeOf(scopeOf({ links, trusted: [] }));
      assert.equal((await call(server, 'read_file_content', { fileId: CONFIGURED_DEEP }, route)).refused, null);
      for (let [tool, args] of [
        ['update_file', { fileId: CONFIGURED_DEEP }],
        ['update_file', { fileId: CONFIGURED_SUB }],
        ['create_file', { parentId: CONFIGURED_SUB }],
        ['get_file_permissions', { fileId: CONFIGURED_SUB }],
      ]) {
        assert.equal((await call(server, tool, args, route)).refused, null, `${tool} ${links}`);
      }
    }
    let found = await call(server, 'search_files', {}, routeOf(scopeOf({ links: [CONFIGURED_SUB] })));
    assert.deepEqual(found.value.files.map(file => file.id), [CONFIGURED_SUB, CONFIGURED_DEEP]);
  });

  it('leaves audits, consultations and MAIN as they were', async () => {
    let server = hub();
    let audit = scopeOf({ trusted: [], stage: 'audit', working: false, linkedOnly: false });
    let main = scopeOf({ trusted: [], stage: 'orchestrate', working: false, linkedOnly: false });
    let consultation = consultationScope(taskScopeOf(scopeOf({ trusted: [] })), 'peer-reviewer');
    for (let scope of [audit, main, consultation]) {
      let route = routeOf(scope);
      assert.deepEqual(scope.allow.folders, [CONFIGURED, FOLDER]);
      assert.deepEqual(await reads(server, DEEP_FILE, route), [null, null, null]);
      let found = await call(server, 'search_files', {}, route);
      assert.deepEqual(found.value.files.map(file => file.id), [FILE, SUBFOLDER, SHORTCUT, FOLDER, CONFIGURED_SUB]);
      assert.equal((await call(server, 'list_folder', { folderId: FOLDER }, route)).refused, 'linked_only_tool');
    }
    for (let config of [AGENT_SCOPE, {}]) {
      assert.equal((await call(hub(config), 'list_folder', { folderId: FOLDER }, null)).refused, 'linked_only_tool', 'a caller without a task');
    }
  });

  it('releases nothing for a folder whose source is not recorded, and keeps the link of a file', async () => {
    let route = routeOf(scopeOf({ links: [FOLDER, TARGET], recorded: false }));
    let server = hub();
    assert.deepEqual(await reads(server, FILE, route), ['outside_scope', 'not_linked', 'not_linked']);
    assert.deepEqual(await reads(server, TARGET, route), [null, null, null]);
    let listing = await call(server, 'list_folder', { folderId: FOLDER }, route);
    assert.equal(listing.refused, 'nothing_linked');
    assert.match(listing.text, /older card has no recorded source: remove it and add it again/);

    let card = {
      body: folderLink(FOLDER),
      metadata: {
        tracker: {
          taskId: 'row-1',
        },
      },
    };
    let write = (fields) => {
      let stamps = withLinkedFiles(card.metadata.callerStamps, { current: card, card, ...fields }, cards);
      return { ...card, metadata: { ...card.metadata, callerStamps: stamps } };
    };
    let edited = write({ caller: { type: 'agent_run' } });
    assert.deepEqual(edited.metadata.callerStamps, { releasedFiles: [FOLDER] }, 'an edit of an older card proves no source');
    assert.deepEqual(sourcedFolders(edited), []);
    let row = write({ caller: { type: 'daemon' }, textSource: 'tracker_row', input: { body: card.body } });
    assert.deepEqual(sourcedFolders(row), [FOLDER]);
    assert.deepEqual(sourcedFolders({ ...row, body: 'The link is gone.' }), []);
    let file = { body: `https://drive.google.com/file/d/${FILE}/view` };
    assert.deepEqual(withLinkedFiles({}, { textSource: 'tracker_row', input: file, card: file }, cards), { releasedFiles: [FILE] }, 'a file is no folder');
    let child = parent => withLinkedFiles({}, { caller: { type: 'daemon' }, card: { body: card.body }, parent }, cards);
    assert.deepEqual(child(row).sourcedFolders, [FOLDER]);
    assert.equal(child(edited).sourcedFolders, undefined, 'a child card gets no more than its parent has');
  });

  it('releases a file of a linked folder for listing, reading, metadata and download only', async () => {
    let server = hub();
    let route = routeOf(scopeOf({ links: [FOLDER, TARGET] }));
    for (let tool of ['get_file_permissions', 'list_file_revisions']) {
      let answer = await call(server, tool, { fileId: FILE }, route);
      assert.equal(answer.refused, 'outside_scope', tool);
      assert.match(answer.text, /only for listing, reading, metadata and download/);
      assert.equal((await call(server, tool, { fileId: FOLDER }, route)).refused, 'linked_folder_operation');
      assert.equal((await call(server, tool, { fileId: TARGET }, route)).refused, null, 'a file that is linked itself');
    }
    toolsOf = () => [
      {
        name: 'get_folder_tree',
        inputSchema: {
          properties: {
            folderId: {},
          },
        },
        annotations: {
          readOnlyHint: true,
        },
      },
    ];
    assert.equal((await call(server, 'get_folder_tree', { folderId: FOLDER }, route)).refused, 'linked_folder_operation');
    toolsOf = product => GOOGLE_TOOLS[product];
    assert.equal((await call(hub(AGENT_SCOPE, 'docs'), 'read_doc', { documentId: FILE }, route, 'docs')).refused, null);
    for (let tool of ['get_values', 'get_spreadsheet']) {
      assert.equal((await call(hub(AGENT_SCOPE, 'sheets'), tool, { spreadsheetId: FILE }, route, 'sheets')).refused, null);
    }
  });

  it('asks for the direct folder of a file before the configured ones', async () => {
    assert.equal((await call(hub(), 'read_file_content', { fileId: FILE }, routeOf(scopeOf()))).refused, null);
    assert.deepEqual(requested, [FILE]);
  });

  it('names the listing and the setting when Google wants a confirmation', async () => {
    searchFails = new WorkspaceMcpError('confirmation_required', 'Google requires a person to confirm search_files.');
    let answer = await call(hub(), 'list_folder', { folderId: FOLDER }, routeOf(scopeOf()));
    assert.equal(answer.refused, 'confirmation_required');
    assert.match(answer.text, /^google_drive_list_folder: .*"google-workspace"\]\.approvals: \{ "drive": \{ "search_files": "ALLOW_TOOL_ALWAYS"/);
    searchFails = new Error('quota');
    assert.equal((await call(hub(), 'list_folder', { folderId: FOLDER }, routeOf(scopeOf()))).text, 'quota');
  });

  it('offers the listing in the catalog, and the tool record follows the links', async () => {
    let { tools } = await hub().request('tools/list');
    assert.equal(tools.filter(tool => tool.name === 'google_drive_list_folder' && tool.annotations.readOnlyHint).length, 1);
    let decisionOf = (scope, releasedFolders) => {
      let record = deriveToolRecord({
        stage: scope.stage,
        approval_mode: 'yolo',
        route: {
          provider: 'codex',
        },
      }, {
        scope,
        releasedFolders,
        catalog: {
          tools,
          failed: [],
        },
      });
      return record.groups.find(group => group.names.includes('google_drive_list_folder')).callable;
    };
    assert.equal(decisionOf(scopeOf(), [FOLDER]), true);
    assert.equal(decisionOf(scopeOf(), []), false);
  });
});
