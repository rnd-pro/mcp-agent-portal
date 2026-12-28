import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createCloudTeamMemory } from '../../src/node/team-memory/cloud-team-memory.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { extractResourceGroupDiagnostics, parseResourceGroupDiagnostics, prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';

describe('chat delegate routing', () => {
  let tmpDir;
  let sg;
  let proxyManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-delegate-routing-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    proxyManager = { projectRoot: tmpDir, broadcastMonitor() {} };
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('a chat whose saved conversation is gone', () => {
    function chatWithSession(fields = {}) {
      let project = sg.addProject({ path: tmpDir, name: 'Project' });
      let chat = sg.createChat({ name: 'Talk', projectId: project.id, agent: 'orchestrator', provider: 'claude', ...fields }, 'test');
      sg.updateChatSession(chat.id, 'saved-session');
      return chat;
    }

    function endWithoutConversation(chat, evidence = 'missing_reported') {
      let router = new TaskRouter({ ...proxyManager, stateGraph: sg });
      sg.updateChatTask(chat.id, 'task-gone');
      router.route({ params: { taskId: 'task-gone', type: 'error', data: {
        meta: { chatId: chat.id },
        error: 'No conversation found',
        result: { resumeFailure: { provider: 'claude', sessionId: 'saved-session', evidence } },
      } } });
    }

    let send = (chat, options = {}) => prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id, session_id: 'saved-session', prompt: 'Go on with the draft.',
    }, { stateGraph: sg, source: 'chat', ...options });
    let eventsOf = chat => sg.getChat(chat.id).messages.filter(item => item.type?.startsWith('session_'));

    it('tells the person, and starts a new conversation with the next message', async () => {
      let chat = chatWithSession();
      endWithoutConversation(chat);
      assert.deepEqual(eventsOf(chat).map(item => item.type), ['session_missing']);
      let { args } = await send(chat);
      assert.equal(args.session_id, undefined);
      assert.match(args.prompt, /^\[Session\] The earlier messages of this chat are not available[^]*Go on with the draft\.$/);
      assert.deepEqual(eventsOf(chat).map(item => item.type), ['session_missing', 'session_replaced']);
      assert.equal(eventsOf(chat)[1].details.reason, 'history_missing');

      sg.updateChatSession(chat.id, 'new-session');
      let next = await send(chat, {});
      assert.equal(next.args.session_id, 'new-session', 'a page that still names the gone conversation goes on in the new one');
      assert.doesNotMatch(next.args.prompt, /\[Session\]/);
      assert.equal(eventsOf(chat).at(-1).type, 'session_resumed');
      let resumed = await prepareDelegateTaskCall(proxyManager, 'delegate_task', { chat_id: chat.id, prompt: 'And now?' }, { stateGraph: sg, source: 'chat' });
      assert.equal(resumed.args.session_id, 'new-session');
      assert.doesNotMatch(resumed.args.prompt, /\[Session\]/);
    });

    it('keeps the conversation for every other failure and for every caller but the person', async () => {
      let chat = chatWithSession();
      endWithoutConversation(chat, 'uncertain');
      assert.deepEqual(eventsOf(chat), []);
      assert.equal((await send(chat)).args.session_id, 'saved-session');
      endWithoutConversation(chatWithSession());
      let gone = chatWithSession();
      sg.updateChat(gone.id, { missingSession: 'saved-session' });
      assert.equal((await send(gone, { source: 'board' })).args.session_id, 'saved-session');
    });

    it('leaves the chats of MAIN, of a project orchestrator and of a card to their recovery', async () => {
      let main = chatWithSession();
      let project = chatWithSession();
      let card = chatWithSession({ workItemKey: 'card-1' });
      sg.set('orchestrationMain', { chatId: main.id });
      sg.set('projectOrchestrators', { shop: { chatId: project.id } });
      for (let chat of [main, project, card]) {
        endWithoutConversation(chat);
        assert.deepEqual(eventsOf(chat), []);
        assert.equal((await send(chat)).args.session_id, 'saved-session');
      }
    });
  });

  it('applies chat orchestration defaults to same-chat MCP delegation', async () => {
    let projectPath = path.join(tmpDir, 'project');
    let project = sg.addProject({ path: projectPath, name: 'Project' });
    let chat = sg.createChat({
      name: 'Main',
      projectId: project.id,
      agent: 'orchestrator',
      provider: 'antigravity',
      model: 'default',
      approval_mode: 'yolo',
      resource_group: 'reasoning-heavy',
      goalIntentActive: true,
    }, 'test');

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Plan the work',
      reasoningEffort: 'ultra',
      reasoning_effort: 'max',
      serviceTier: 'priority',
      service_tier: 'future-tier',
    }, { stateGraph: sg, source: 'test' });

    assert.equal(prepared.args.agent_slug, 'orchestrator');
    assert.equal(prepared.args.resource_group, 'reasoning-heavy');
    assert.equal(prepared.args.approval_mode, 'yolo');
    assert.equal(prepared.args.provider, undefined);
    assert.equal(prepared.args.model, undefined);
    assert.equal(prepared.args.reasoningEffort, undefined);
    assert.equal(prepared.args.reasoning_effort, undefined);
    assert.equal(prepared.args.serviceTier, undefined);
    assert.equal(prepared.args.service_tier, undefined);
    assert.equal(prepared.args.cwd, projectPath);
    assert.match(prepared.args.prompt, /^\[Goal Intent\]/);
    assert.deepEqual(prepared.delegationPolicy, {
      accessMode: 'yolo',
      accessModeSource: 'chat',
      readOnly: false,
      resourceGroup: 'reasoning-heavy',
      routingOverride: false,
      sessionInherited: false,
    });
  });

  it('injects active goal context for MCP delegate calls bound to a chat', async () => {
    let chat = sg.createChat({ name: 'Goal chat', agent: 'orchestrator' }, 'test');
    let goal = sg.createChatGoal({ chatId: chat.id, title: 'Ship MCP parity' }, 'test');

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Continue',
    }, { stateGraph: sg, source: 'test' });

    assert.match(prepared.args.prompt, /^\[Active Goal\]/);
    assert.match(prepared.args.prompt, new RegExp(goal.id));
  });

  it('inherits persisted Codex execution settings for direct chat delegation', async () => {
    let chat = sg.createChat({
      name: 'Codex chat',
      agent: 'orchestrator',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      reasoningEffort: 'ultra',
      serviceTier: 'priority',
    }, 'test');

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Continue with saved settings',
    }, { stateGraph: sg, source: 'test' });

    assert.equal(prepared.args.provider, 'codex');
    assert.equal(prepared.args.model, 'gpt-5.6-sol');
    assert.equal(prepared.args.reasoningEffort, 'ultra');
    assert.equal(prepared.args.serviceTier, 'priority');
  });

  it('injects selected queued goal messages into chat-bound MCP delegation', async () => {
    let chat = sg.createChat({ name: 'Goal queue chat', agent: 'orchestrator' }, 'test');
    let goal = sg.createChatGoal({ chatId: chat.id, title: 'Ship queue parity' }, 'test');
    let queued = sg.enqueueChatGoalMessage(goal.id, {
      id: 'queued-1',
      text: 'Apply this queued correction.',
      delivery: 'after',
    }, 'test');
    sg.enqueueChatGoalMessage(goal.id, {
      id: 'queued-2',
      text: 'Do not apply this queued note yet.',
      delivery: 'after',
    }, 'test');

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Continue the active goal.',
      goal_message_ids: [queued.item.id],
    }, { stateGraph: sg, source: 'test' });

    assert.match(prepared.args.prompt, /^\[Active Goal\]/);
    assert.match(prepared.args.prompt, /\[Goal Queue\]/);
    assert.match(prepared.args.prompt, /Apply this queued correction\./);
    assert.doesNotMatch(prepared.args.prompt, /Do not apply this queued note yet\./);
    assert.ok(prepared.args.prompt.indexOf('[Goal Queue]') > prepared.args.prompt.indexOf('[Active Goal]'));
    assert.equal(prepared.args.goal_message_ids, undefined);
    assert.equal(prepared.args.goalQueueMessages, undefined);
  });

  it('creates child chats for MCP sub-delegation without leaking parent resource group to explicit agents', async () => {
    let parent = sg.createChat({
      name: 'Parent',
      agent: 'orchestrator',
      resource_group: 'reasoning-heavy',
      approval_mode: 'yolo',
    }, 'test');
    sg.createChatGoal({ chatId: parent.id, title: 'Parent goal' }, 'test');

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      parent_chat_id: parent.id,
      agent_slug: 'backend-engineer',
      prompt: 'Implement the backend slice',
    }, { stateGraph: sg, source: 'test' });

    assert.ok(prepared.createdChat?.id);
    assert.equal(prepared.args.chat_id, prepared.createdChat.id);
    assert.equal(prepared.createdChat.parentChatId, parent.id);
    assert.equal(prepared.createdChat.agent, 'backend-engineer');
    assert.equal(prepared.args.agent_slug, 'backend-engineer');
    assert.equal(prepared.args.resource_group, undefined);
    assert.equal(prepared.args.approval_mode, undefined);
    assert.match(prepared.args.prompt, /^\[Active Goal\]/);
  });

  it('inherits parent resource group for default orchestrator MCP sub-delegation', async () => {
    let parent = sg.createChat({
      name: 'Parent',
      agent: 'orchestrator',
      provider: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
      resource_group: 'reasoning-heavy',
      approval_mode: 'yolo',
    }, 'test');

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      parent_chat_id: parent.id,
      prompt: 'Continue orchestration',
    }, { stateGraph: sg, source: 'test' });

    assert.equal(prepared.args.agent_slug, 'orchestrator');
    assert.equal(prepared.args.resource_group, 'reasoning-heavy');
    assert.equal(prepared.args.approval_mode, 'yolo');
    assert.equal(prepared.args.provider, undefined);
    assert.equal(prepared.args.model, undefined);
  });

  it('does not reuse saved chat sessions when routing is overridden', async () => {
    let chat = sg.createChat({
      name: 'Main',
      agent: 'orchestrator',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      resource_group: 'implementation',
    }, 'test');
    sg.updateChatSession(chat.id, 'claude-session');

    let inherited = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Continue same route',
    }, { stateGraph: sg, source: 'test' });
    assert.equal(inherited.args.session_id, 'claude-session');
    assert.equal(inherited.args.fallback_prompt, undefined);

    let switched = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Switch to Codex read-only',
      resource_group: 'orchestration-readonly',
    }, { stateGraph: sg, source: 'test' });
    assert.equal(switched.args.session_id, undefined);
    assert.equal(switched.args.fallback_prompt, undefined);
    assert.equal(switched.args.resource_group, 'orchestration-readonly');
    assert.equal(switched.delegationPolicy.accessMode, null);
    assert.equal(switched.delegationPolicy.accessModeSource, 'agent_pool_resource_group');
    assert.equal(switched.delegationPolicy.readOnly, true);
    assert.equal(switched.delegationPolicy.routingOverride, true);
  });

  it('keeps the chat session when the caller repeats the chat route, and drops it for another model', async () => {
    let chat = sg.createChat({
      name: 'Card',
      agent: 'orchestrator',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
    }, 'test');
    sg.updateChatSession(chat.id, 'card-session');

    let same = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Next stage on the same route',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
    }, { stateGraph: sg, source: 'test' });
    assert.equal(same.args.session_id, 'card-session');

    let other = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Escalated stage',
      provider: 'claude',
      model: 'claude-haiku-5-5',
    }, { stateGraph: sg, source: 'test' });
    assert.equal(other.args.session_id, undefined);
  });

  it('treats resource_group none as an explicit group clear', async () => {
    let chat = sg.createChat({
      name: 'Main',
      agent: 'orchestrator',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      resource_group: 'reasoning-heavy',
    }, 'test');
    sg.updateChatSession(chat.id, 'claude-session');

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Continue without a group',
      resource_group: 'none',
      provider: 'codex',
      model: 'gpt-test',
    }, { stateGraph: sg, source: 'test' });

    assert.equal(prepared.args.resource_group, undefined);
    assert.equal(prepared.args.provider, 'codex');
    assert.equal(prepared.args.model, 'gpt-test');
    assert.equal(prepared.args.session_id, undefined);
  });

  it('adds Project Graph findings of the checkout at its revision from files hints, without the hub or a model', async () => {
    let projectPath = path.join(tmpDir, 'project');
    fs.mkdirSync(path.join(projectPath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projectPath, 'src/demo.js'), [
      'export class DemoRoute {',
      '  handleFocus() {',
      '    return renderRoute(this);',
      '  }',
      '}',
      '',
      'export function renderRoute(route) {',
      '  return String(route);',
      '}',
      '',
    ].join('\n'));
    let git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: projectPath,
      encoding: 'utf8',
    }).trim();
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    let project = sg.addProject({ path: projectPath, name: 'Project' });
    let chat = sg.createChat({
      name: 'Main',
      projectId: project.id,
      agent: 'backend-engineer',
    }, 'test');
    let calls = [];
    proxyManager.requestFromChild = async (...args) => {
      calls.push(args);
      return {};
    };

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Update the focused route',
      files: [path.join(projectPath, 'src/demo.js')],
    }, { stateGraph: sg, source: 'test' });

    assert.equal(calls.length, 0);
    assert.equal(prepared.args.agent_slug, 'orchestrator');
    assert.deepEqual(prepared.args.files, [path.join(projectPath, 'src/demo.js')]);
    assert.deepEqual(prepared.args.focus_graph.files, ['src/demo.js']);
    assert.ok(prepared.args.focus_graph.symbols.some(symbol => symbol.name === 'DemoRoute'));
    assert.ok(prepared.args.focus_graph.symbols.some(symbol => symbol.name === 'renderRoute'));
    assert.equal(prepared.technicalContext.revision.sha, git('rev-parse', 'HEAD'));
    assert.equal(prepared.args.focus_graph.revision, prepared.technicalContext.revision.key);
    assert.match(prepared.args.prompt, /Technical context \(Project Graph, model-free\) at revision/);
    assert.match(prepared.args.prompt, /consumers of renderRoute: 1/);
    assert.equal(fs.existsSync(path.join(projectPath, 'src/.project-graph-cache.json')), false);
  });

  it('does not load project graph focus context when context mode is off', async () => {
    let chat = sg.createChat({ name: 'Main', agent: 'backend-engineer' }, 'test');
    let calls = [];
    proxyManager.requestFromChild = async (...args) => {
      calls.push(args);
      return {};
    };

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Update the focused route',
      files: ['src/demo.js'],
      context_mode: 'off',
    }, { stateGraph: sg, source: 'test' });

    assert.deepEqual(prepared.args.files, ['src/demo.js']);
    assert.equal(prepared.args.agent_slug, 'orchestrator');
    assert.equal(prepared.args.focus_graph, undefined);
    assert.equal(calls.length, 0);
  });

  it('hands Agent Pool the Team Memory prompt of the delegated agent when Team Memory is in Google Workspace', async () => {
    let chat = sg.createChat({
      name: 'Main',
      agent: 'orchestrator',
    }, 'test');
    let documents = {
      'entry-point-document-0001': [
        '[agents/orchestrator.md](https://docs.google.com/document/d/agent-orchestrator-00001/edit)',
        '[skills/agents/agent-orchestration.md](https://docs.google.com/document/d/skill-orchestration-0001/edit)',
      ].join('\n'),
      'agent-orchestrator-00001': '---\nname: orchestrator\nrole: executor\n---\nYou are the orchestrator.',
      'skill-orchestration-0001': 'Delegate through the Portal.',
    };
    let teamMemory = createCloudTeamMemory({
      entryPoint: 'entry-point-document-0001',
      readDocument: async (id) => {
        if (!(id in documents)) throw new Error(`no document ${id}`);
        return documents[id];
      },
      readRevision: async () => '1',
    });
    let options = {
      stateGraph: sg,
      source: 'test',
      teamMemory,
      workspace: null,
    };

    let prepared = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Plan the work',
    }, options);
    assert.equal(prepared.args.agent_slug, 'orchestrator');
    assert.equal(prepared.args.system_prompt, 'You are the orchestrator.');
    assert.match(prepared.args.run_context, /^\[RUN CONTEXT [0-9a-f]{12}\]/);

    let staged = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Plan the work',
      stage_skills: ['agent-orchestration'],
    }, options);
    assert.match(staged.args.system_prompt, /^Delegate through the Portal\./, 'the stage skills reach the role resolution');

    let explicit = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Plan the work',
      system_prompt: 'Given by the caller',
    }, options);
    assert.equal(explicit.args.system_prompt, 'Given by the caller');

    let local = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      chat_id: chat.id,
      prompt: 'Plan the work',
    }, {
      ...options,
      teamMemory: null,
    });
    assert.equal(local.args.system_prompt, undefined);
    assert.equal(local.preparation.source, 'local');

    let missing = await prepareDelegateTaskCall(proxyManager, 'delegate_task', {
      parent_chat_id: chat.id,
      prompt: 'Write it',
      agent_slug: 'writer',
    }, options);
    assert.equal(missing.args.route.refused, true, 'a role Team Memory cannot resolve parks the run instead of failing it');
    assert.equal(missing.args.route.kind, 'context');
    assert.match(missing.args.route.message, /Team Memory has no document for agents\/writer\.md/);
  });
});

describe('parse resource group diagnostics', () => {
  it('parses missing resource group error with available alternatives', () => {
    let errorText = `❌ Resource group \`nonexistent\` not found.

Available resource groups (2):
  - \`orchestration-readonly\` (provider: codex, model: gpt-5, capacity: 0/3)
  - \`reasoning-heavy\` (provider: opencode, model: deepseek/deepseek-v4-pro, capacity: 1/2, fallback: codex/gpt-5)`;

    let diagnostics = parseResourceGroupDiagnostics(errorText);

    assert.equal(diagnostics.errorKind, 'not_found');
    assert.equal(diagnostics.groupName, 'nonexistent');
    assert.equal(diagnostics.availableCount, 2);
    assert.equal(diagnostics.reason.includes('not configured'), true);

    assert.equal(diagnostics.availableGroups[0].name, 'orchestration-readonly');
    assert.equal(diagnostics.availableGroups[0].provider, 'codex');
    assert.equal(diagnostics.availableGroups[0].model, 'gpt-5');
    assert.deepEqual(diagnostics.availableGroups[0].capacity, { active: 0, max: 3 });

    assert.equal(diagnostics.availableGroups[1].name, 'reasoning-heavy');
    assert.equal(diagnostics.availableGroups[1].provider, 'opencode');
    assert.equal(diagnostics.availableGroups[1].model, 'deepseek/deepseek-v4-pro');
    assert.deepEqual(diagnostics.availableGroups[1].capacity, { active: 1, max: 2 });
    assert.deepEqual(diagnostics.availableGroups[1].fallbackProfiles, ['codex/gpt-5']);
  });

  it('parses at-capacity resource group error with alternatives', () => {
    let errorText = `⚠️ Resource group \`reasoning-heavy\` is at capacity (2/2 active tasks). Wait for an existing task in this group to complete, or use an available alternative.

Available resource groups (1):
  - \`implementation\` (provider: opencode, model: default, capacity: 2/4)`;

    let diagnostics = parseResourceGroupDiagnostics(errorText);

    assert.equal(diagnostics.errorKind, 'at_capacity');
    assert.equal(diagnostics.groupName, 'reasoning-heavy');
    assert.deepEqual(diagnostics.capacity, { active: 2, max: 2 });
    assert.equal(diagnostics.availableCount, 1);
    assert.equal(diagnostics.reason.includes('no available capacity'), true);

    assert.equal(diagnostics.availableGroups[0].name, 'implementation');
    assert.equal(diagnostics.availableGroups[0].provider, 'opencode');
    assert.equal(diagnostics.availableGroups[0].model, 'default');
    assert.deepEqual(diagnostics.availableGroups[0].capacity, { active: 2, max: 4 });
  });

  it('returns null for non-resource-group errors', () => {
    assert.equal(parseResourceGroupDiagnostics('Some other error happened'), null);
    assert.equal(parseResourceGroupDiagnostics(''), null);
    assert.equal(parseResourceGroupDiagnostics(null), null);
  });

  it('extracts diagnostics from task result object', () => {
    let taskResult = {
      content: [{
        type: 'text',
        text: `❌ Resource group \`missing-group\` not found.

Available resource groups (1):
  - \`orchestration-readonly\` (provider: codex)`,
      }],
    };

    let diagnostics = extractResourceGroupDiagnostics(taskResult);
    assert.equal(diagnostics.errorKind, 'not_found');
    assert.equal(diagnostics.groupName, 'missing-group');
    assert.equal(diagnostics.availableCount, 1);
  });

  it('returns null from task result without resource group errors', () => {
    let taskResult = {
      content: [{ type: 'text', text: 'Some non-rg error' }],
    };

    assert.equal(extractResourceGroupDiagnostics(taskResult), null);
    assert.equal(extractResourceGroupDiagnostics({ content: [] }), null);
    assert.equal(extractResourceGroupDiagnostics(null), null);
  });

  it('parses error without any available groups', () => {
    let errorText = `❌ Resource group \`missing-group\` not found.

No other resource groups are available in this workspace.`;

    let diagnostics = parseResourceGroupDiagnostics(errorText);
    assert.equal(diagnostics.errorKind, 'not_found');
    assert.equal(diagnostics.groupName, 'missing-group');
    assert.equal(diagnostics.availableCount, 0);
    assert.deepEqual(diagnostics.availableGroups, []);
  });

  it('parses at-capacity error with no other groups having capacity', () => {
    let errorText = `⚠️ Resource group \`reasoning-heavy\` is at capacity (2/2 active tasks). Wait for an existing task in this group to complete, or use an available alternative.

No other resource groups currently have capacity in this workspace.`;

    let diagnostics = parseResourceGroupDiagnostics(errorText);
    assert.equal(diagnostics.errorKind, 'at_capacity');
    assert.equal(diagnostics.groupName, 'reasoning-heavy');
    assert.deepEqual(diagnostics.capacity, { active: 2, max: 2 });
    assert.equal(diagnostics.availableCount, 0);
    assert.deepEqual(diagnostics.availableGroups, []);
  });
});
