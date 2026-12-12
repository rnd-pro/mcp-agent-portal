import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { createMcpClient } from '../../src/node/google-workspace/mcp-client.js';
import { normalizePermissions, requiredScopes, toolAllowed } from '../../src/node/google-workspace/permissions.js';
import { createUsageMeter } from '../../src/node/google-workspace/usage-meter.js';
import { agentToolName, createWorkspaceService, workspaceServerUrl } from '../../src/node/google-workspace/workspace-service.js';
import { createFakeGoogle, createMemorySecrets, FAKE_SHEETS_TOOLS, signInFake } from './fixtures/fake-google-sheets.js';

const SPREADSHEET_ID = 'test-spreadsheet';
// 2026-12-11 12:00 in Los Angeles (UTC-8): 12 hours before the quota day resets.
const NOON_PACIFIC = Date.parse('2026-12-11T20:00:00Z');

function fakeGoogle() {
  return createFakeGoogle({
    spreadsheetId: SPREADSHEET_ID,
    sheet: 'Tasks',
    grid: [
      [
        'Task',
      ],
      [
        '=1+1',
      ],
    ],
  });
}

describe('google workspace permissions', () => {
  it('requests per product the highest level any consumer needs', () => {
    let permissions = normalizePermissions({
      queue: {
        sheets: 'write',
      },
      agents: {
        sheets: 'read',
        docs: 'read',
        drive: 'none',
      },
    });
    assert.deepEqual(requiredScopes(permissions), [
      'https://www.googleapis.com/auth/spreadsheets',
      'https://www.googleapis.com/auth/documents.readonly',
    ]);
    assert.equal(normalizePermissions({
      agents: {
        drive: 'admin',
      },
    }).agents.drive, 'read');
  });

  it('allows read access only to tools the server marks read-only', () => {
    let [getValues, , updateValues] = FAKE_SHEETS_TOOLS;
    assert.equal(toolAllowed(getValues, 'read'), true);
    assert.equal(toolAllowed(updateValues, 'read'), false);
    assert.equal(toolAllowed(updateValues, 'write'), true);
    assert.equal(toolAllowed(getValues, 'none'), false);
  });
});

describe('workspace MCP client', () => {
  let google;
  let token;

  beforeEach(async () => {
    google = fakeGoogle();
    token = google.grantRefreshToken('tester@example.com');
  });

  async function accessToken() {
    let response = await google.fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: token,
      }).toString(),
    });
    return (await response.json()).access_token;
  }

  function client(getAccessToken = accessToken, onRequest) {
    return createMcpClient({
      url: workspaceServerUrl('sheets'),
      fetch: google.fetch,
      getAccessToken,
      onRequest,
    });
  }

  it('initializes once, lists tools and reads JSON and event-stream answers', async () => {
    let methods = [];
    let mcp = client(accessToken, method => methods.push(method));

    assert.deepEqual((await mcp.listTools()).map(tool => tool.name), FAKE_SHEETS_TOOLS.map(tool => tool.name));
    google.state.mcpSse = true;
    let values = await mcp.callTool('get_values', {
      spreadsheetId: SPREADSHEET_ID,
      range: '\'Tasks\'',
    });

    assert.deepEqual(values.values, [
      [
        'Task',
      ],
      [
        '=1+1',
      ],
    ]);
    assert.deepEqual(methods, [
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
    ]);
  });

  it('retries a refused token once and then asks for a new sign-in', async () => {
    let forced = [];
    let mcp = client(async (options = {}) => {
      forced.push(Boolean(options.forceRefresh));
      return 'not-a-token';
    });

    await assert.rejects(mcp.listTools(), {
      code: 'google_auth_required',
      reason: 'token_refused',
    });
    assert.deepEqual(forced, [
      false,
      true,
    ]);
  });

  it('reports a used-up quota with the server\'s retry delay', async () => {
    let mcp = client();
    await mcp.listTools();
    google.state.mcpQuotaExceeded = 1;

    await assert.rejects(mcp.callTool('get_values', {
      spreadsheetId: SPREADSHEET_ID,
      range: '\'Tasks\'',
    }), {
      code: 'quota_exceeded',
      retryAfterMs: 30_000,
    });
  });

  it('names a call that Google holds for a person\'s confirmation', async () => {
    let mcp = createMcpClient({
      url: workspaceServerUrl('sheets'),
      getAccessToken: async () => 'token',
      fetch: async (url, init) => {
        let message = JSON.parse(init.body);
        if (message.method !== 'tools/call') {
          return Response.json({
            jsonrpc: '2.0',
            id: message.id,
            result: {},
          });
        }
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: -32021,
            data: {
              requiredCapabilities: {
                elicitation: {
                  form: {},
                },
              },
            },
            message: 'Action could not be completed. This action requires user confirmation, which this client does not support.',
          },
        }, {
          status: 400,
        });
      },
    });

    await assert.rejects(mcp.callTool('get_values', {
      spreadsheetId: SPREADSHEET_ID,
      range: '\'Tasks\'',
    }), {
      code: 'confirmation_required',
      message: /confirm get_values/,
    });
  });
});

describe('workspace usage meter', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-usage-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('counts requests per Pacific quota day and alerts once at 80 % and at the limit', () => {
    let clock = NOON_PACIFIC;
    let alerts = [];
    let options = {
      filePath: path.join(tmpDir, 'usage.json'),
      dailyLimit: 10,
      now: () => clock,
      onAlert: alert => alerts.push(alert.reason),
    };
    let meter = createUsageMeter(options);

    for (let i = 0; i < 11; i += 1) meter.record('sheets', i % 2 ? 'agents' : 'queue');

    assert.deepEqual(alerts, [
      'quota_warning',
      'quota_exhausted',
    ]);
    assert.deepEqual(createUsageMeter(options).snapshot().products.sheets, {
      total: 11,
      queue: 6,
      agents: 5,
    });
    clock += 12 * 3600_000;
    assert.deepEqual(meter.snapshot().products, {});
  });

  it('stretches the poll interval to leave the agents\' share of the day', () => {
    let meter = createUsageMeter({
      filePath: path.join(tmpDir, 'usage.json'),
      now: () => NOON_PACIFIC,
    });

    assert.equal(meter.msUntilReset(), 12 * 3600_000);
    // 3,500 of 5,000 for the queue over 12 h: one poll every ~12.3 s, so a 60 s base wins.
    assert.equal(meter.pollDelayMs({
      product: 'sheets',
      baseMs: 60_000,
      callsPerPoll: 1,
    }), 60_000);
    for (let i = 0; i < 3_450; i += 1) meter.record('sheets', 'agents');
    // 50 calls left for 12 h.
    assert.equal(meter.pollDelayMs({
      product: 'sheets',
      baseMs: 60_000,
      callsPerPoll: 1,
    }), 864_000);
    for (let i = 0; i < 50; i += 1) meter.record('sheets', 'agents');
    assert.equal(meter.pollDelayMs({
      product: 'sheets',
      baseMs: 60_000,
      callsPerPoll: 1,
    }), 12 * 3600_000);
  });
});

describe('workspace service', () => {
  let tmpDir;
  let google;
  let secrets;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-service-'));
    google = fakeGoogle();
    secrets = createMemorySecrets();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function service(permissions) {
    return createWorkspaceService({
      dir: tmpDir,
      permissions,
      secrets,
      fetch: google.fetch,
      now: () => NOON_PACIFIC,
    });
  }

  it('limits each consumer to its permission and meters it', async () => {
    let workspace = service({
      queue: {
        sheets: 'read',
      },
    });
    signInFake(workspace.account, secrets, google);
    let queue = workspace.client('queue', 'sheets');

    await queue.callTool('get_values', {
      spreadsheetId: SPREADSHEET_ID,
      range: '\'Tasks\'',
    });
    await assert.rejects(queue.callTool('update_spreadsheet', {
      spreadsheetId: SPREADSHEET_ID,
      requests: [],
    }), {
      code: 'permission_denied',
    });
    assert.equal(google.state.writes.length, 0);
    assert.deepEqual(await workspace.client('queue', 'docs').listTools(), []);
    assert.equal(workspace.usage.snapshot().products.sheets.queue, 4);

    workspace.setPermissions({
      queue: {
        sheets: 'write',
      },
    });
    assert.equal(await queue.allows('update_spreadsheet'), true);
  });

  it('reports a needed sign-in once a client is imported', () => {
    let workspace = service();
    assert.equal(workspace.status().needsSignIn, false);
    workspace.account.importClient({
      clientId: '123456789-fakeclient.apps.googleusercontent.com',
      clientSecret: 'x',
    });
    assert.equal(workspace.status().needsSignIn, true);
    assert.match(workspace.status().setupUrl, /isAgent=true/);
  });

  it('shows agents the allowed tools under product names and forwards their calls', async () => {
    let workspace = service({
      agents: {
        sheets: 'read',
      },
    });
    let server = createAgentServer(workspace, 'sheets');
    assert.deepEqual((await server.request('tools/list')).tools, []);
    signInFake(workspace.account, secrets, google);

    let names = (await server.request('tools/list')).tools.map(tool => tool.name);
    assert.deepEqual(names, [
      agentToolName('sheets', 'get_values'),
      agentToolName('sheets', 'get_spreadsheet'),
    ]);
    let read = await server.request('tools/call', {
      name: 'google_sheets_get_values',
      arguments: {
        spreadsheetId: SPREADSHEET_ID,
        range: '\'Tasks\'',
      },
    });
    assert.match(read.content[0].text, /=1\+1/);
    let refused = await server.request('tools/call', {
      name: 'google_sheets_update_spreadsheet',
      arguments: {
        spreadsheetId: SPREADSHEET_ID,
        requests: [],
      },
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /does not allow update_spreadsheet/);
  });
});
