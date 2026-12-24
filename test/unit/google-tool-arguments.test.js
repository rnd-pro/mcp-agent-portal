// The arguments of a working role's Google calls: each one is known to the tool's schema, and none names a file unseen.
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_ROUTE_META, createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { createAgentScope, normalizeAgentScope } from '../../src/node/google-workspace/agent-scope.js';
import { GOOGLE_TOOLS } from './fixtures/google-workspace-tools.js';

const LINKED = 'linked-document-000000001';
const SHEET = 'linked-spreadsheet-000001';
const CONFIGURED = 'configured-folder-0000001';
const OTHER = 'file-of-another-task-0001';

let calls;
let toolsOf;

function hub(product = 'drive') {
  return createAgentServer({
    client: () => ({
      listTools: async () => toolsOf(product),
      async callToolRaw(name) {
        calls.push(name);
        return {
          content: [],
        };
      },
    }),
  }, product, {
    scope: createAgentScope({
      scope: normalizeAgentScope({
        enabled: true,
        revisionGuard: false,
        allow: {
          folders: [CONFIGURED],
        },
        roles: {
          developer: {
            write: ['drive', 'docs', 'sheets'],
          },
        },
      }),
      parentsOf: async () => [],
      fileOf: async () => ({
        mimeType: 'application/pdf',
      }),
      revisionOf: async () => '1',
    }),
  });
}

function route(stage) {
  return {
    verified: true,
    role: 'developer',
    stage,
    taskFiles: [LINKED, SHEET],
    releasedFiles: [LINKED, SHEET],
  };
}

async function call(server, tool, args, caller, product = 'drive') {
  let result = await server.request('tools/call', {
    name: `google_${product}_${tool}`,
    arguments: args,
    _meta: {
      [AGENT_ROUTE_META]: caller,
    },
  });
  return {
    refused: result.structuredContent?.refused ?? null,
  };
}

describe('arguments of Google tool calls', () => {
  beforeEach(() => {
    calls = [];
    toolsOf = product => GOOGLE_TOOLS[product];
  });

  it('refuses arguments of a working role that could name a file unseen', async () => {
    let server = hub();
    let work = route('execute');
    let refusal = async (tool, args) => (await call(server, tool, args, work)).refused;
    for (let args of [{ file_id: OTHER }, { fileId: LINKED, file_id: OTHER }, { fileId: LINKED, FileId: OTHER }]) {
      assert.equal(await refusal('read_file_content', args), 'unknown_argument', JSON.stringify(args));
    }
    assert.equal(await refusal('create_file', { title: 'New', parent_id: OTHER }), 'unknown_argument');
    assert.equal(await refusal('read_file_content', { fileId: [OTHER] }), 'unchecked_file_argument');
    assert.equal(await refusal('get_shared_drive_metadata', { sharedDriveId: 'shared-drive-0000000000001' }), 'unchecked_file_argument');
    toolsOf = () => [
      {
        name: 'read_file_content',
        annotations: {
          readOnlyHint: true,
        },
      },
    ];
    assert.equal(await refusal('read_file_content', { fileId: LINKED }), 'schema_unknown');
    assert.equal(calls.length, 0);
    for (let stage of ['audit', 'consult', null]) {
      assert.equal((await call(server, 'read_file_content', { file_id: OTHER }, route(stage))).refused, null, 'as before');
    }
  });

  it('lets every documented argument of the Google tools through, except those that name an unchecked file', async () => {
    let samples = {
      fileId: LINKED,
      documentId: LINKED,
      spreadsheetId: SHEET,
      parentId: CONFIGURED,
    };
    let refused = [];
    for (let [product, tools] of Object.entries(GOOGLE_TOOLS)) {
      let server = hub(product);
      for (let tool of tools) {
        for (let name of Object.keys(tool.inputSchema.properties)) {
          let own = ['fileId', 'documentId', 'spreadsheetId'].find(argument => argument in tool.inputSchema.properties);
          let args = {
            ...(own ? { [own]: samples[own] } : {}),
            [name]: samples[name] ?? 'value',
          };
          let answer = await call(server, tool.name, args, route('execute'), product);
          if (answer.refused) refused.push(`${tool.name} ${name} ${answer.refused}`);
        }
      }
    }
    assert.deepEqual(refused, [
      'download_file_content revisionId unknown_argument',
      'get_file_metadata snippetVerbosity unknown_argument',
      'get_file_metadata includeRichMetadata unknown_argument',
      'get_file_metadata includeExternalityState unknown_argument',
      'get_shared_drive_metadata sharedDriveId unchecked_file_argument',
      'copy_sheet_to_another_spreadsheet destinationSpreadsheetId unchecked_file_argument',
    ], 'metadata and download had their own shorter list before');
  });
});
