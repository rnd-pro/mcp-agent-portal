// The tool record of a run, end to end inside the Portal: derived at intake from the hub's catalog, the resource group and
// the run guard, carried by the task scope, and followed by the allowed tools, the run guard, the hub and the status.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { preparationEvent } from '../../src/node/chat-events/config-events.js';
import { callerRoute, createAgentScope, normalizeAgentScope } from '../../src/node/google-workspace/agent-scope.js';
import { LINKED_FILE_TOOLS } from '../../src/node/google-workspace/linked-files.js';
import { AGENT_ROUTE_META, createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { recordCreatedChat } from '../../src/node/orchestration/chat-access.js';
import { META_TOOLS } from '../../src/node/proxy/mcp-multiplexer.js';
import { callableTools, filterPublicMcpTools } from '../../src/node/proxy/mcp-tool-visibility.js';
import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';
import { readCatalog } from '../../src/node/resource-policy/tool-record.js';
import { TASK_SECRET_HEADER } from '../../src/node/server/agent-identity-resolver.js';
import { touchesLimitState } from '../../src/node/server/state-write-guard.js';
import { _routeToolCall, startWebServer } from '../../src/node/server/web-server.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { prepareDelegationContext, recordPreparation } from '../../src/node/team-memory/delegation-context.js';
import { taskScopeOf } from '../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { claudeRunGuard, decideToolUse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { narrowedToolList, refusedTool, toolEntries } from '../../packages/agent-pool-mcp/src/runner/tool-record.js';
import { getTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { getGlobalConfigPath } from '../../packages/agent-pool-mcp/src/runtime/paths.js';

const LINKED_DOC = 'linked-brief-doc-00000001';
const TEAM_FOLDER = 'team-memory-folder-0001';
const TEAM_DOC = 'team-memory-document-01';
const OTHER_DOC = 'file-of-another-task-01';
const TRACKER = 'tracker-sheet-0000000001';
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
  orchestrate: ['workflow_board', ...READ_TOOLS, ...LINKED_TOOLS],
  execute: READ_TOOLS,
  design: [...READ_TOOLS, ...LINKED_TOOLS],
};
const GOOGLE_TOOLS = {
  docs: ['read_doc'],
  drive: ['read_file_content', 'search_files', 'list_folder', ...LINKED_FILE_TOOLS],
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
      servers: new Map(Object.keys(GOOGLE_TOOLS).map(product => [`google-${product}`, {
        process: {},
      }])),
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

  async function prepare({ stage = 'execute', role = stage, linked = false, released = true, enabled = false, args = {}, options = {} } = {}) {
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
        linkedFiles: linked && released ? [LINKED_DOC] : [],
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
      connectedTools: async () => ({
        tools: catalog(),
        failed: [],
      }),
      config: {
        plugins: {
          'tracker-queue': {
            source: {
              spreadsheetId: TRACKER,
            },
          },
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
      caller: {
        type: 'agent_run',
        name: 'engineer',
        taskId: 'task-1',
      },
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
        for (let name of LINKED_TOOLS) assert.equal(hub.has(name), role !== 'execute' && linked, `${role} ${name}`);
      }
    }
  });

  it('is information only for an audit and for MAIN: their list and hub stay as they are', async () => {
    for (let { scope } of [
      await prepare({ stage: 'audit' }),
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

  it('reports a folder with a recorded source that the role cannot list, and offers the listing when it can', async () => {
    let folder = 'linked-folder-0000000001';
    let body = `https://drive.google.com/drive/folders/${folder}`;
    let lists = async (sourcedFolders, tools) => {
      sg.commit([{
        op: 'set',
        path: 'workflowCards/card-1',
        value: {
          body,
          metadata: {
            callerStamps: {
              releasedFiles: [folder],
              ...(sourcedFolders ? { sourcedFolders } : {}),
            },
          },
        },
      }], 'test');
      writeGroup({
        execute: tools,
      });
      let { scope, call } = await prepare({
        args: {
          work_item: {
            id: 'card-1',
            body,
            linkedFiles: [folder],
          },
        },
      });
      return {
        warnings: scope.tools.warnings.map(({ code, name }) => [code, name]),
        callable: toolEntries(scope.tools).find(entry => entry.name === 'google_drive_list_folder').callable,
        named: call.run_context.includes('google_drive_list_folder: lists'),
      };
    };
    assert.deepEqual(await lists([folder], LINKED_TOOLS), {
      warnings: [['linked_files_unreachable', `${HUB}google_drive_list_folder`]],
      callable: false,
      named: false,
    });
    assert.deepEqual(await lists([folder], [...LINKED_TOOLS, 'google_drive_list_folder']), {
      warnings: [],
      callable: true,
      named: true,
    });
    assert.deepEqual(await lists(null, [...LINKED_TOOLS, 'google_drive_list_folder']), {
      warnings: [],
      callable: false,
      named: false,
    });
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

  function prepareChat(chatId, args = {}, enabled = false) {
    return prepare({
      stage: null,
      role: 'orchestrate',
      enabled,
      linked: true,
      args,
      options: {
        source: 'chat',
        contextChatId: chatId,
        contextChat: sg.getChat(chatId) ?? sg.get(`chats/${chatId}`),
      },
    });
  }

  it('keeps a chat under the limits of the run that created it, whatever its parent does later', async () => {
    let { scope, preparation } = await prepare();
    let owner = sg.createChat({ name: 'Owner' });
    let parent = sg.createChat({ name: 'Parent' });
    recordPreparation(sg, parent.id, preparation);
    let created = {};
    for (let [name, context, parentChatId] of [
      ['byWorker', contextOf(scope), parent.id],
      ['byWorkerWithoutParent', contextOf(scope), null],
      ['byWorkerUnderOwner', contextOf(scope), owner.id],
      ['byAudit', contextOf((await prepare({ stage: 'audit' })).scope), parent.id],
    ]) {
      created[name] = sg.createChat({ name, parentChatId }).id;
      recordCreatedChat(sg, created[name], context);
    }
    recordPreparation(sg, parent.id, {
      ...preparation,
      scope: {
        ...preparation.scope,
        working: false,
      },
    });
    for (let name of ['byWorker', 'byWorkerWithoutParent', 'byWorkerUnderOwner']) {
      assert.equal((await prepareChat(created[name])).scope.working, true, name);
    }
    assert.equal((await prepareChat(created.byAudit)).scope.working, false);
    assert.equal((await prepareChat(owner.id)).scope.working, false);
    let unrecorded = sg.createChat({ name: 'Older child', parentChatId: owner.id }).id;
    assert.equal((await prepareChat(unrecorded)).scope.working, true, 'an unknown creator gets the tighter limits');
    for (let path of [`chatAccess/${created.byWorker}`, 'chatAccess', `chats/${created.byWorker}/parentChatId`]) {
      assert.equal(touchesLimitState([{
        op: 'set',
        path,
        value: null,
      }]), true, path);
    }
    let moved = await handlePortalOrchestratorTool(proxy, 'update_chat', {
      chatId: created.byWorker,
      parentChatId: owner.id,
    }, 'mcp-http', {
      stateGraph: sg,
      context: contextOf(scope),
    });
    assert.equal(moved.isError, true);
    assert.equal(sg.getChat(created.byWorker).parentChatId, parent.id);
  });

  // What the Google server of the hub answers a run for one file: the reason of the refusal, or null.
  async function googleAnswer(scope, tool, fileId) {
    let service = {
      client: () => ({
        listTools: async () => GOOGLE_TOOLS.drive.map(name => ({
          name,
          inputSchema: {
            type: 'object',
            properties: {
              fileId: {},
            },
          },
          annotations: {
            readOnlyHint: true,
          },
        })),
        callToolRaw: async () => ({
          content: [],
        }),
      }),
    };
    let server = createAgentServer(service, 'drive', {
      scope: createAgentScope({
        scope: normalizeAgentScope({
          enabled: scope.enforced,
          allow: scope.enforced ? {
            folders: [TEAM_FOLDER],
          } : {},
        }, {
          trackerIds: [TRACKER],
        }),
        parentsOf: async id => (id === TEAM_DOC ? [TEAM_FOLDER] : []),
        fileOf: async () => ({
          parents: [TEAM_FOLDER],
          mimeType: 'application/pdf',
        }),
        revisionOf: async () => '1',
      }),
    });
    let result = await server.request('tools/call', {
      name: `google_drive_${tool}`,
      arguments: {
        fileId,
      },
      _meta: {
        [AGENT_ROUTE_META]: callerRoute(contextOf(scope), sg),
      },
    });
    return result.structuredContent?.refused ?? null;
  }

  it('gives metadata and download of unlinked files to no owner chat and no read-only run, with the scope on or off', async () => {
    let chat = sg.createChat({ name: 'Owner' });
    for (let enabled of [false, true]) {
      let ownerChat = (await prepareChat(chat.id, {}, enabled)).scope;
      assert.equal(ownerChat.working, false);
      let readOnly = (await prepare({ enabled, linked: true, args: { read_only: true } })).scope;
      assert.equal(readOnly.working, true);
      assert.equal(readOnly.readOnly, true);
      for (let tool of LINKED_FILE_TOOLS) {
        for (let id of [LINKED_DOC, TEAM_DOC, OTHER_DOC]) {
          assert.ok(await googleAnswer(ownerChat, tool, id), `owner chat ${tool} ${id} enabled=${enabled}`);
        }
        assert.equal(await googleAnswer(readOnly, tool, LINKED_DOC), null);
        assert.equal(await googleAnswer(readOnly, tool, TEAM_DOC), 'not_linked');
        assert.equal(await googleAnswer(readOnly, tool, TRACKER), 'file_denied');
        for (let context of [{ stage: 'audit' }, { stage: 'consult' }, { stage: 'orchestrate', role: 'main' }]) {
          let { scope } = await prepare({ ...context, enabled });
          assert.equal(await googleAnswer(scope, tool, TEAM_DOC), null, `${JSON.stringify(context)} keeps its path`);
        }
      }
      assert.equal(await googleAnswer(ownerChat, 'read_file_content', TEAM_DOC), null, 'the present read of a chat');
      assert.equal(await googleAnswer(readOnly, 'read_file_content', TRACKER), 'file_denied', `enabled=${enabled}`);
    }
    let main = sg.createChat({ name: 'MAIN' });
    sg.commit([{
      op: 'set',
      path: 'orchestrationMain',
      value: {
        chatId: main.id,
      },
    }], 'test');
    let { scope } = await prepareChat(main.id, {}, true);
    assert.equal(scope.working || scope.linkedOnly, false);
    assert.equal(await googleAnswer(scope, 'download_file_content', TEAM_DOC), null, 'the MAIN chat keeps its path');
  });

  it('holds a scope of an older run to its linked files by its stage', async () => {
    let { linkedOnly, working, ...older } = (await prepare({ enabled: true })).scope;
    assert.equal(linkedOnly && working, true);
    assert.equal(await googleAnswer(older, 'download_file_content', TEAM_DOC), 'nothing_linked');
    assert.equal(await googleAnswer({ ...older, stage: 'audit' }, 'download_file_content', TEAM_DOC), null);
  });

  it('names a link without a trusted source, reads its file and gives no metadata or download of it', async () => {
    for (let enabled of [false, true]) {
      let { scope, call } = await prepare({
        role: 'design',
        linked: true,
        released: false,
        enabled,
      });
      assert.deepEqual([scope.taskFiles, scope.releasedFiles], [[LINKED_DOC], []]);
      assert.match(call.run_context, new RegExp(`metadata and download are not released to this run: ${LINKED_DOC}.*may open them`));
      assert.equal(await googleAnswer(scope, 'download_file_content', LINKED_DOC), 'nothing_linked');
      assert.equal(await googleAnswer(scope, 'read_file_content', LINKED_DOC), null, 'readable as before');
    }
    let claimed = await prepare({
      linked: true,
      options: {
        source: 'mcp',
      },
    });
    assert.deepEqual(claimed.scope.releasedFiles, [], 'only the board says which links have a trusted source');
  });

  it('lets a chat read the files its goal links to, without their metadata and download', async () => {
    let chat = sg.createChat({ name: 'Owner' });
    sg.createChatGoal({
      chatId: chat.id,
      title: `Summarize https://docs.google.com/document/d/${LINKED_DOC}/edit`,
    });
    for (let enabled of [false, true]) {
      let { scope } = await prepareChat(chat.id, { work_item: undefined }, enabled);
      assert.deepEqual([scope.taskFiles, scope.releasedFiles], [[LINKED_DOC], []]);
      assert.equal(await googleAnswer(scope, 'read_file_content', LINKED_DOC), null, `enabled=${enabled}`);
      for (let tool of LINKED_FILE_TOOLS) assert.equal(await googleAnswer(scope, tool, LINKED_DOC), 'nothing_linked', tool);
    }
  });

  it('says that a role without a list calls nothing, and counts the tools instead of naming them', async () => {
    writeGroup({});
    let { scope, preparation, call } = await prepare();
    let [group] = scope.tools.groups;
    assert.deepEqual([group.callable, group.layer, group.names, group.count], [false, 'role_list', [], catalog().length]);
    assert.deepEqual(preparation.scope.tools.providers[0].refused, [{
      layer: 'role_list',
      reason: group.reason,
      count: catalog().length,
    }]);
    assert.match(call.run_context, /can call \(claude\): none/);
  });

  it('names the servers that did not list their tools instead of calling a listed tool unknown', async () => {
    writeGroup({
      execute: ['google_docs_raed_doc', ...READ_TOOLS],
    });
    let preparedWith = failed => prepare({
      options: {
        connectedTools: async () => ({
          tools: catalog(),
          failed,
        }),
      },
    });
    let warningsOf = ({ scope }) => scope.tools.warnings.map(warning => [warning.code, warning.name]);
    let complete = await preparedWith([]);
    assert.deepEqual(warningsOf(complete), [['unknown_tool', 'mcp__agent-portal__google_docs_raed_doc']]);
    assert.doesNotMatch(complete.call.run_context, /incomplete/);
    let incomplete = await preparedWith(['google-docs']);
    assert.deepEqual(warningsOf(incomplete), [['server_not_listed', 'google-docs']]);
    assert.match(incomplete.call.run_context, /list of Portal tools is incomplete.*: google-docs\./);
    assert.match(incomplete.call.run_context, /Every other one of the servers that listed their tools is refused/);
  });

  it('does not wait for a hub that never answers', async () => {
    assert.equal(await readCatalog(() => new Promise(() => {}), 10), null);
  });

  it('connects the hub to the record: its catalog, its tool list and its discovery follow the calling run', async (t) => {
    // Held, so that no background service starts; then released for the requests of the test only.
    let desktopTrial = {
      port: 0,
      held: true,
    };
    let { server, proxyManager } = startWebServer(dir, {
      desktopTrial,
    });
    t.after(() => {
      proxyManager.stopAll();
      server.close();
    });
    await once(server, 'listening');
    desktopTrial.held = false;
    let pending = 0;
    let most = 0;
    let failing = null;
    proxyManager.servers = proxy.servers;
    proxyManager.requestFromChild = async (name, method, params) => {
      most = Math.max(most, pending += 1);
      await new Promise(resolve => setImmediate(resolve));
      pending -= 1;
      if (name === failing) throw new Error('no answer');
      return proxy.requestFromChild(name, method, params);
    };
    let connected = await proxyManager.connectedTools();
    assert.deepEqual(connected.failed, []);
    assert.equal(most, proxy.servers.size, 'the servers are asked at the same time');
    let named = connected.tools.map(tool => tool.name);
    for (let product of Object.keys(GOOGLE_TOOLS)) {
      for (let tool of googleTools(product)) assert.ok(named.includes(tool.name), tool.name);
    }
    failing = 'google-docs';
    await _routeToolCall(proxyManager, 'discover_tools', {});
    connected = await proxyManager.connectedTools();
    assert.deepEqual(connected.failed, ['google-docs']);
    assert.ok(connected.tools.some(tool => tool.name === 'google_docs_read_doc'), 'the last answer is kept');
    failing = null;

    writeGroup({
      execute: ['discover_tools', 'call_tool', ...READ_TOOLS],
    });
    let { scope } = await prepare();
    let { secret } = getTaskSecretStore().mint({
      taskId: 'task-1',
      serverAssignedSlug: 'engineer',
      scope,
    });
    let run = await hubTools(server.address().port, secret, [
      { name: 'discover_tools', arguments: {} },
      { name: 'google_docs_read_doc', arguments: {} },
      { name: 'call_tool', arguments: { name: 'google_docs_read_doc', arguments: {} } },
      { name: 'google_drive_search_files', arguments: {} },
      { name: 'call_tool', arguments: { name: 'google_drive_search_files', arguments: {} } },
    ]);
    assert.ok(run.names.includes('google_docs_read_doc'));
    assert.equal(run.names.includes('google_drive_search_files'), false);
    assert.deepEqual(
      JSON.parse(run.calls[0].content[0].text).tools.map(tool => tool.name).sort(),
      [...READ_TOOLS].sort(),
    );
    assert.equal(run.calls[1].isError, undefined);
    assert.equal(run.calls[2].isError, undefined);
    assert.match(run.calls[3].content[0].text, /not available to this run/);
    assert.match(run.calls[4].content[0].text, /not available to this run/);
    let unrestricted = await hubTools(server.address().port);
    assert.ok(unrestricted.names.includes('google_drive_search_files'), 'a caller without a record');
    assert.deepEqual(forwarded, ['google_docs_read_doc', 'google_docs_read_doc']);
  });

  async function hubTools(port, secret, calls = []) {
    let session = null;
    let send = async (method, params = {}) => {
      let response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(secret ? { [TASK_SECRET_HEADER]: secret } : {}),
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params,
        }),
      });
      session = response.headers.get('mcp-session-id') ?? session;
      let text = await response.text();
      return JSON.parse(text.startsWith('{') ? text : text.split('data: ')[1]);
    };
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: {
        name: 'test',
        version: '1',
      },
    });
    let answer = await send('tools/list');
    assert.ok(answer.result, JSON.stringify(answer));
    let results = [];
    for (let call of calls) results.push((await send('tools/call', call)).result);
    return {
      names: answer.result.tools.map(tool => tool.name),
      calls: results,
    };
  }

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
