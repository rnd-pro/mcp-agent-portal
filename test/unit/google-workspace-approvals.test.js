import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeApprovals } from '../../src/node/google-workspace/approvals.js';
import { createMcpClient } from '../../src/node/google-workspace/mcp-client.js';
import { createWorkspaceService, workspaceServerUrl } from '../../src/node/google-workspace/workspace-service.js';

const SPREADSHEET_ID = 'test-spreadsheet-0001';
const READ_CHOICES = [
  'ALLOW_ONCE',
  'ALLOW_OWNER_ALWAYS',
  'ALLOW_TOOL_ALWAYS',
  'DENY_ONCE',
];
const WRITE_CHOICES = [
  'ALLOW_ONCE',
  'ALLOW_RESOURCE_ALWAYS',
  'ALLOW_TOOL_ALWAYS',
  'DENY_ONCE',
];

/**
 * A Workspace MCP server that holds every tool call for confirmation, as Google does for a file owned by
 * another account, until an answer is saved for the tool (or, per file, for the tool and file).
 */
function fakeConfirmingServer() {
  let state = {
    saved: new Set(),
    calls: [],
  };

  function rpc(id, result) {
    return Response.json({
      jsonrpc: '2.0',
      id,
      result,
    });
  }

  async function fetch(url, init) {
    let message = JSON.parse(init.body);
    let headers = init.headers;
    if (message.method === 'tools/list') {
      return rpc(message.id, {
        tools: [
          {
            name: 'get_values',
            annotations: {
              readOnlyHint: true,
            },
          },
          {
            name: 'update_spreadsheet',
          },
        ],
      });
    }
    if (message.method !== 'tools/call') return rpc(message.id, {});
    let { name, arguments: args } = message.params;
    state.calls.push({
      name,
      protocol: headers['MCP-Protocol-Version'],
      method: headers['Mcp-Method'],
      toolHeader: headers['Mcp-Name'],
      answer: message.params.inputResponses?.approval_choice?.content?.approval_choice,
    });
    let answer = message.params.inputResponses?.approval_choice?.content?.approval_choice;
    if (answer && message.params.requestState === `state-${name}`) {
      state.saved.add(answer === 'ALLOW_RESOURCE_ALWAYS' ? `${name}:${args.spreadsheetId}` : name);
    }
    if (state.saved.has(name) || state.saved.has(`${name}:${args.spreadsheetId}`)) {
      return rpc(message.id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              tool: name,
            }),
          },
        ],
      });
    }
    let canElicit = message.params._meta?.['io.modelcontextprotocol/clientCapabilities']?.elicitation?.form;
    if (!canElicit) {
      return Response.json({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32021,
          message: 'Action could not be completed. This action requires user confirmation, which this client does not support.',
        },
      }, {
        status: 400,
      });
    }
    return rpc(message.id, {
      resultType: 'input_required',
      requestState: `state-${name}`,
      inputRequests: {
        approval_choice: {
          method: 'elicitation/create',
          params: {
            message: 'This agent wants to use a file of an external user.',
            mode: 'form',
            requestedSchema: {
              properties: {
                approval_choice: {
                  enum: name === 'get_values' ? READ_CHOICES : WRITE_CHOICES,
                  type: 'string',
                },
              },
            },
          },
        },
      },
    });
  }

  return {
    state,
    fetch,
  };
}

describe('google workspace approvals setting', () => {
  it('keeps tool and file approvals and drops owner-wide or one-off answers', () => {
    let warnings = [];
    let approvals = normalizeApprovals({
      sheets: {
        get_values: 'ALLOW_TOOL_ALWAYS',
        update_spreadsheet: 'ALLOW_RESOURCE_ALWAYS',
        get_spreadsheet: 'ALLOW_OWNER_ALWAYS',
        append_values: 'ALLOW_ONCE',
      },
      calendar: {
        list_events: 'ALLOW_TOOL_ALWAYS',
      },
    }, message => warnings.push(message));

    assert.deepEqual(approvals, {
      sheets: {
        get_values: 'ALLOW_TOOL_ALWAYS',
        update_spreadsheet: 'ALLOW_RESOURCE_ALWAYS',
      },
    });
    assert.equal(warnings.length, 3);
  });
});

describe('workspace MCP client approvals', () => {
  function client(server, approvals, onApproval) {
    return createMcpClient({
      url: workspaceServerUrl('sheets'),
      getAccessToken: async () => 'token',
      fetch: server.fetch,
      approvalChoice: tool => approvals[tool],
      onApproval,
    });
  }

  it('answers the prompt with the saved choice once, then calls without asking', async () => {
    let server = fakeConfirmingServer();
    let answered = [];
    let mcp = client(server, {
      get_values: 'ALLOW_TOOL_ALWAYS',
    }, approval => answered.push(approval));
    let args = {
      spreadsheetId: SPREADSHEET_ID,
      range: 'Tasks',
    };

    assert.deepEqual(await mcp.callTool('get_values', args), {
      tool: 'get_values',
    });
    assert.deepEqual(await mcp.callTool('get_values', args), {
      tool: 'get_values',
    });

    assert.deepEqual(answered, [
      {
        tool: 'get_values',
        choice: 'ALLOW_TOOL_ALWAYS',
        args,
      },
    ]);
    assert.deepEqual(server.state.calls.map(call => [
      call.protocol,
      call.method ?? null,
      call.toolHeader ?? null,
      call.answer ?? null,
    ]), [
      [
        '2025-06-18',
        null,
        null,
        null,
      ],
      [
        '2026-07-28',
        'tools/call',
        'get_values',
        null,
      ],
      [
        '2026-07-28',
        'tools/call',
        'get_values',
        'ALLOW_TOOL_ALWAYS',
      ],
      [
        '2025-06-18',
        null,
        null,
        null,
      ],
    ]);
  });

  it('leaves a tool without a saved choice to a person', async () => {
    let server = fakeConfirmingServer();
    let mcp = client(server, {
      get_values: 'ALLOW_TOOL_ALWAYS',
    });

    await assert.rejects(mcp.callTool('update_spreadsheet', {
      spreadsheetId: SPREADSHEET_ID,
      requests: [],
    }), {
      code: 'confirmation_required',
    });
    assert.equal(server.state.calls.length, 1);
  });

  it('refuses a saved choice that Google does not offer for the tool', async () => {
    let server = fakeConfirmingServer();
    let mcp = client(server, {
      get_values: 'ALLOW_RESOURCE_ALWAYS',
    });

    await assert.rejects(mcp.callTool('get_values', {
      spreadsheetId: SPREADSHEET_ID,
      range: 'Tasks',
    }), {
      code: 'confirmation_required',
      message: /does not offer ALLOW_RESOURCE_ALWAYS for get_values/,
    });
    assert.equal(server.state.saved.size, 0);
  });
});

describe('workspace service approvals', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-approvals-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function account(method) {
    return {
      method,
      getAccessToken: async () => 'token',
      status: () => ({
        method,
        signedIn: true,
        scopes: [],
      }),
    };
  }

  function service(method, server) {
    return createWorkspaceService({
      dir: tmpDir,
      account: account(method),
      fetch: server.fetch,
      permissions: {
        queue: {
          sheets: 'write',
        },
      },
      approvals: {
        sheets: {
          get_values: 'ALLOW_TOOL_ALWAYS',
          update_spreadsheet: 'ALLOW_RESOURCE_ALWAYS',
        },
      },
    });
  }

  it('gives the service account\'s saved answers and records them with the file for per-file ones', async () => {
    let server = fakeConfirmingServer();
    let workspace = service('service-account', server);
    let sheets = workspace.client('queue', 'sheets');

    await sheets.callTool('get_values', {
      spreadsheetId: SPREADSHEET_ID,
      range: 'Tasks',
    });
    await sheets.callTool('update_spreadsheet', {
      spreadsheetId: SPREADSHEET_ID,
      requests: [],
    });

    let { approvals } = workspace.status();
    assert.deepEqual(approvals.settings.sheets, {
      get_values: 'ALLOW_TOOL_ALWAYS',
      update_spreadsheet: 'ALLOW_RESOURCE_ALWAYS',
    });
    assert.deepEqual(approvals.answered.map(({ product, tool, choice, resource }) => [
      product,
      tool,
      choice,
      resource,
    ]), [
      [
        'sheets',
        'get_values',
        'ALLOW_TOOL_ALWAYS',
        null,
      ],
      [
        'sheets',
        'update_spreadsheet',
        'ALLOW_RESOURCE_ALWAYS',
        SPREADSHEET_ID,
      ],
    ]);
  });

  it('gives no saved answers for a person\'s own sign-in', async () => {
    let server = fakeConfirmingServer();
    let workspace = service('oauth', server);

    await assert.rejects(workspace.client('queue', 'sheets').callTool('get_values', {
      spreadsheetId: SPREADSHEET_ID,
      range: 'Tasks',
    }), {
      code: 'confirmation_required',
    });
    assert.deepEqual(workspace.status().approvals, {
      settings: {},
      answered: [],
    });
  });
});
