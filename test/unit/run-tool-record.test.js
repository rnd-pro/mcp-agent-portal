// The tool record of a run, end to end inside the Portal: derived at intake from the hub's catalog, the resource group and
// the run guard, carried by the task scope, and followed by the allowed tools, the run guard, the hub and the status.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { preparationEvent } from '../../src/node/chat-events/config-events.js';
import { LINKED_FILE_TOOLS } from '../../src/node/google-workspace/agent-scope.js';
import { META_TOOLS } from '../../src/node/proxy/mcp-multiplexer.js';
import { callableTools, filterPublicMcpTools } from '../../src/node/proxy/mcp-tool-visibility.js';
import { touchesLimitState } from '../../src/node/server/state-write-guard.js';
import { _routeToolCall } from '../../src/node/server/web-server.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { prepareDelegationContext, recordPreparation } from '../../src/node/team-memory/delegation-context.js';
import { taskScopeOf } from '../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { claudeRunGuard, decideToolUse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { narrowedToolList, refusedTool, toolEntries } from '../../packages/agent-pool-mcp/src/runner/tool-record.js';
import { getGlobalConfigPath } from '../../packages/agent-pool-mcp/src/runtime/paths.js';

const LINKED_DOC = 'linked-brief-doc-00000001';
const TEAM_FOLDER = 'team-memory-folder-0001';
const HUB = 'mcp__agent-portal__';
const GROUP = 'fixture-group';
const PROFILE = {
  provider: 'claude',
  model: 'claude-sonnet-5',
};
const READ_TOOLS = ['google_docs_read_doc', 'google_drive_read_file_content'];
const LINKED_TOOLS = LINKED_FILE_TOOLS.map(name => `google_drive_${name}`);
const ROLE_LISTS = {
  main: ['workflow_board', ...READ_TOOLS],
  orchestrate: ['workflow_board', ...READ_TOOLS],
  execute: READ_TOOLS,
  design: [...READ_TOOLS, ...LINKED_TOOLS],
};
const GOOGLE_TOOLS = {
  docs: ['read_doc'],
  drive: ['read_file_content', 'search_files', ...LINKED_FILE_TOOLS],
};
const MEMORY = {
  open: () => ({
    catalog: async () => new Map(),
    paths: async () => [],
    metadataCatalog: async () => [],
    documentByPath: async () => null,
    resolveAgent: async () => ({
      prompt: 'You are the engineer.',
      skills: [],
      linked: [],
      named: [],
    }),
    used: () => ({}),
    stats: () => ({
      revisionChecks: 0,
      exports: 0,
      cacheHits: 0,
      bytes: 0,
    }),
  }),
};

describe('tool record of a run', () => {
  let dir;
  let sg;
  let forwarded;
  let proxy;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-tool-record-'));
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
    });
    forwarded = [];
    proxy = {
      servers: new Map(Object.keys(GOOGLE_TOOLS).map(product => [`google-${product}`, {}])),
      async requestFromChild(server, method, params) {
        let product = server.slice('google-'.length);
        if (method === 'tools/list') return { tools: googleTools(product) };
        forwarded.push(params.name);
        return { content: [] };
      },
    };
    writeGroup(ROLE_LISTS);
  });

  afterEach(() => {
    sg.flush();
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
    fs.rmSync(getGlobalConfigPath('resource-groups.json'), {
      force: true,
    });
  });

  function googleTools(product) {
    return GOOGLE_TOOLS[product].map(name => ({
      name: `google_${product}_${name}`,
      annotations: {
        readOnlyHint: true,
      },
    }));
  }

  function catalog() {
    return filterPublicMcpTools([...META_TOOLS, ...Object.keys(GOOGLE_TOOLS).flatMap(googleTools)]);
  }

  function writeGroup(lists, mode = 'auto_edit') {
    let roles = Object.fromEntries(['main', 'orchestrate', 'execute', 'audit', 'consult', 'subagent', 'design'].map(role => [role, {
      ...PROFILE,
      approval_mode: mode,
      allowed_tools: (lists[role] ?? []).map(name => (name.startsWith('mcp__') ? name : `${HUB}${name}`)),
    }]));
    let file = getGlobalConfigPath('resource-groups.json');
    fs.mkdirSync(path.dirname(file), {
      recursive: true,
    });
    fs.writeFileSync(file, JSON.stringify({
      [GROUP]: {
        ...PROFILE,
        roles,
      },
    }));
  }

  async function prepare({ stage = 'execute', role = stage, linked = false, enabled = false, args = {}, options = {} } = {}) {
    let call = {
      agent_slug: 'engineer',
      stage,
      prompt: 'Do the work',
      resource_group: GROUP,
      resource_group_role: role,
      resource_group_routes: [{
        ...PROFILE,
        route: PROFILE,
      }],
      work_item: {
        id: 'card-1',
        title: 'Summarize the brief',
        body: linked ? `https://docs.google.com/document/d/${LINKED_DOC}/edit` : 'No link.',
        acceptance: ['Done'],
      },
      ...args,
    };
    let { preparation } = await prepareDelegationContext(sg, call, {
      contextChatId: null,
      contextChat: null,
      projectId: 'demo',
      source: 'workflow-board',
      teamMemory: MEMORY,
      workspace: null,
      connectedTools: async () => catalog(),
      config: {
        plugins: {
          'google-workspace': {
            agentScope: {
              enabled,
              ...(enabled ? { allow: { folders: [TEAM_FOLDER] } } : {}),
            },
          },
        },
      },
      ...options,
    });
    return {
      call,
      preparation,
      scope: taskScopeOf(call.access_scope),
    };
  }

  function contextOf(scope) {
    return {
      verifiedSlug: 'engineer',
      verifiedTaskId: 'task-1',
      verifiedScope: scope,
    };
  }

  // The call the board makes possible for a tool: one that the stage's own rules allow when any does.
  function guardAllows(scope, name) {
    let guard = claudeRunGuard({
      stage: scope.stage,
      readOnly: scope.readOnly,
      access: {
        enforced: false,
        deniedIds: [],
      },
      operations: null,
      workItemId: scope.workItemId,
      scope,
    });
    let actions = catalog().find(tool => tool.name === name).inputSchema?.properties?.action?.enum ?? [undefined];
    let inputs = name === 'call_tool' ? [{ name: 'get_portal_status', arguments: {} }] : actions.map(action => ({
      action,
      cardId: scope.workItemId,
    }));
    return inputs.some(tool_input => decideToolUse({
      tool_name: `${HUB}${name}`,
      tool_input,
    }, guard) === null);
  }

  it('agrees with the allowed tools, the hub list and the run guard, for each working role and connected tool', async () => {
    for (let role of ['orchestrate', 'execute', 'design']) {
      for (let linked of [false, true]) {
        let { scope } = await prepare({
          stage: role === 'design' ? 'execute' : role,
          role,
          linked,
        });
        assert.equal(scope.working, true);
        let entries = toolEntries(scope.tools);
        assert.deepEqual(entries.map(entry => entry.name).sort(), catalog().map(tool => tool.name).sort());
        let named = new Set(ROLE_LISTS[role]);
        let list = new Set(narrowedToolList(ROLE_LISTS[role].map(name => `${HUB}${name}`), scope.tools, 'claude'));
        let hub = new Set(callableTools(catalog(), contextOf(scope)).map(tool => tool.name));
        for (let entry of entries) {
          let label = `${role} ${entry.name} linked=${linked}`;
          assert.equal(list.has(`${HUB}${entry.name}`), entry.callable, label);
          assert.equal(hub.has(entry.name), entry.callable, label);
          assert.equal(guardAllows(scope, entry.name), entry.callable, label);
          assert.ok(!entry.callable || named.has(entry.name), `${label}: the record grants nothing`);
          assert.equal(Boolean(entry.layer && entry.reason), !entry.callable, label);
        }
        assert.ok(entries.some(entry => entry.callable));
        for (let name of LINKED_TOOLS) assert.equal(hub.has(name), role === 'design' && linked, `${role} ${name}`);
      }
    }
  });

  it('is information only for an audit and for MAIN: their list and hub stay as they are', async () => {
    for (let { scope } of [
      await prepare({ stage: 'audit' }),
      await prepare({ stage: 'execute', args: { read_only: true } }),
      await prepare({ stage: 'orchestrate', role: 'main' }),
    ]) {
      assert.equal(scope.working, false);
      assert.ok(scope.tools.groups.length);
      assert.deepEqual(callableTools(catalog(), contextOf(scope)), catalog());
      for (let entry of toolEntries(scope.tools).filter(item => item.layer !== 'role_list')) {
        assert.equal(guardAllows(scope, entry.name), entry.callable, `${scope.stage} ${entry.name}`);
      }
    }
  });

  it('refuses search at the hub, directly and through call_tool, and names the layer', async () => {
    let { scope } = await prepare();
    let options = {
      context: contextOf(scope),
    };
    for (let [name, args] of [
      ['google_drive_search_files', {}],
      ['call_tool', { name: 'google_drive_search_files', arguments: {} }],
    ]) {
      let result = await _routeToolCall(proxy, name, args, options);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^\[Portal tools\] .*allowed tools of its role/, name);
    }
    assert.deepEqual(forwarded, []);
    assert.equal((await _routeToolCall(proxy, 'google_docs_read_doc', {}, options)).isError, undefined);
    assert.deepEqual(forwarded, ['google_docs_read_doc']);
  });

  it('tells the run and the status what it can call', async () => {
    let { call, preparation } = await prepare({
      stage: 'execute',
      role: 'design',
      linked: true,
    });
    assert.equal(preparation.refusal, null);
    let line = call.run_context.split('\n').find(item => item.includes('Portal tools this run can call'));
    for (let name of [...READ_TOOLS, ...LINKED_TOOLS]) assert.ok(line.includes(name), name);
    assert.equal(line.includes('google_drive_search_files'), false);
    assert.match(call.run_context, /only for the files linked in this task/);
    let [status] = preparation.scope.tools.providers;
    assert.deepEqual([...status.callable].sort(), [...READ_TOOLS, ...LINKED_TOOLS].sort());
    let { details } = preparationEvent(preparation, null, {
      chatId: 'chat-1',
    });
    assert.ok(details.callableTools[0].startsWith('claude: '));
  });

  it('reports an unknown tool, a tool the stage refuses and linked files without their tools', async () => {
    writeGroup({
      orchestrate: ['google_docs_raed_doc', 'create_chat', ...READ_TOOLS, 'mcp__elsewhere__read'],
    });
    let { preparation, scope } = await prepare({
      stage: 'orchestrate',
      linked: true,
    });
    assert.deepEqual(scope.tools.warnings.map(({ code, name }) => [code, name]), [
      ['unknown_tool', `${HUB}google_docs_raed_doc`],
      ['listed_but_refused', `${HUB}create_chat`],
      ['unknown_tool', 'mcp__elsewhere__read'],
      ...LINKED_TOOLS.map(name => ['linked_files_unreachable', `${HUB}${name}`]),
    ]);
    assert.deepEqual(preparation.scope.tools.warnings, scope.tools.warnings);
    writeGroup(ROLE_LISTS);
    assert.deepEqual((await prepare()).scope.tools.warnings, []);
  });

  it('cannot be changed by an agent: not by the arguments of a call, the state or a role list it names', async () => {
    let forged = {
      schema: 'task-scope/v1',
      fingerprint: 'forged',
      working: false,
      tools: {
        groups: [],
      },
    };
    let { scope } = await prepare({
      args: {
        access_scope: forged,
        allowed_tools: [`${HUB}google_drive_search_files`],
      },
    });
    assert.notEqual(scope.fingerprint, 'forged');
    assert.equal(refusedTool(scope.tools, 'google_drive_search_files').layer, 'role_list');
    assert.deepEqual(narrowedToolList([`${HUB}google_drive_search_files`], scope.tools, 'claude'), []);
    let claimed = await prepare({
      stage: 'orchestrate',
      role: 'main',
      options: {
        source: 'mcp',
      },
    });
    assert.equal(claimed.scope.working, true, 'only the board binds a run to MAIN');
    assert.equal(touchesLimitState([{
      op: 'merge',
      path: 'runPreparations/chat-1',
      value: {},
    }]), true);
  });

  it('binds a chat that a working run delegates to, and no chat of the owner', async () => {
    let { preparation } = await prepare();
    recordPreparation(sg, 'parent', preparation);
    let delegated = parentChatId => prepare({
      stage: null,
      role: 'subagent',
      options: {
        contextChatId: 'child',
        contextChat: {
          parentChatId,
        },
      },
    });
    assert.equal((await delegated('parent')).scope.working, true);
    assert.equal((await delegated(null)).scope.working, false);
    assert.equal((await delegated('unknown')).scope.working, false);
  });

  it('starts without a record when the catalog cannot be read', async () => {
    let { scope } = await prepare({
      options: {
        connectedTools: async () => {
          throw new Error('hub down');
        },
      },
    });
    assert.equal(scope.tools, null);
    assert.equal(scope.working, true);
  });
});
