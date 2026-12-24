import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_ROUTE_META, createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { callerRoute, createAgentScope, normalizeAgentScope } from '../../src/node/google-workspace/agent-scope.js';
import { trustedLinks } from '../../src/node/google-workspace/linked-files.js';
import { resolveTaskScope } from '../../src/node/google-workspace/task-scope.js';
import { deriveToolRecord } from '../../src/node/resource-policy/tool-record.js';
import { consultationScope, taskScopeOf } from '../../packages/agent-pool-mcp/src/runner/agent-access.js';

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
const REMOTE_TOOLS = [
  ...[...READS, 'search_files'].map(name => ({
    name,
    annotations: {
      readOnlyHint: true,
    },
  })),
  ...['update_file', 'create_file', 'share_file'].map(name => ({
    name,
    annotations: {
      readOnlyHint: false,
    },
  })),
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
  client: () => ({
    listTools: async () => REMOTE_TOOLS,
    async callToolRaw(name, args) {
      calls.push({
        name,
        args,
      });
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

function hub(config = AGENT_SCOPE) {
  let fileOf = async (id) => {
    if (unreadable.has(id)) throw new Error(`404 ${id}`);
    return drive[id] ?? {};
  };
  let scope = createAgentScope({
    scope: normalizeAgentScope(config),
    parentsOf: async id => (await fileOf(id)).parents ?? [],
    fileOf,
    revisionOf: async () => '1',
  });
  return createAgentServer(service, 'drive', {
    scope,
  });
}

function folderLink(id) {
  return `https://drive.google.com/drive/folders/${id}`;
}

function scopeOf({ links = [FOLDER], trusted = links, config = AGENT_SCOPE, ...run } = {}) {
  let card = {
    id: 'card-1',
    title: 'Summarize the material',
    body: links.map(folderLink).join('\n'),
    metadata: {
      callerStamps: {
        releasedFiles: trusted,
      },
    },
  };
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
  });
}

async function call(server, tool, args, route) {
  let result = await server.request('tools/call', {
    name: `google_drive_${tool}`,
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
      assert.match((await call(server, tool, { fileId: DEEP_FILE }, route)).text, /must link the file itself or the folder it lies directly in/);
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

  it('refuses a file whose parents cannot be read', async () => {
    let server = hub();
    let route = routeOf(scopeOf());
    unreadable.add(FILE);
    for (let id of [FILE, ORPHAN]) {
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
    assert.equal(await refusal('share_file', { fileId: FOLDER }), 'linked_folder_write');
    assert.equal(await refusal('create_file', { parentId: FOLDER }), 'linked_folder_write');
    unreadable.add(FOLDER);
    assert.equal(await refusal('update_file', { fileId: FOLDER }), 'linked_folder_write');
    assert.equal(calls.length, 0);
    assert.equal(await refusal('update_file', { fileId: TARGET }), null, 'a file that is linked itself');
    assert.equal(await refusal('create_file', { parentId: CONFIGURED }), null);
  });

  it('leaves folders the owner configured as they were, also when the task links to one', async () => {
    let server = hub();
    for (let links of [[], [CONFIGURED]]) {
      let route = routeOf(scopeOf({ links, trusted: [] }));
      assert.equal((await call(server, 'read_file_content', { fileId: CONFIGURED_DEEP }, route)).refused, null);
      assert.equal((await call(server, 'update_file', { fileId: CONFIGURED_DEEP }, route)).refused, null);
    }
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

  it('offers the listing in the catalog, and the tool record follows the links', async () => {
    let { tools } = await hub().request('tools/list');
    assert.equal(tools.filter(tool => tool.name === 'google_drive_list_folder' && tool.annotations.readOnlyHint).length, 1);
    let decisionOf = (scope) => {
      let record = deriveToolRecord({
        stage: scope.stage,
        approval_mode: 'yolo',
        route: {
          provider: 'codex',
        },
      }, {
        scope,
        catalog: {
          tools,
          failed: [],
        },
      });
      return record.groups.find(group => group.names.includes('google_drive_list_folder')).callable;
    };
    assert.equal(decisionOf(scopeOf()), true);
    assert.equal(decisionOf(scopeOf({ trusted: [] })), false);
  });
});
