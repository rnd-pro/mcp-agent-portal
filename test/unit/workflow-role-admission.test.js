import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createGroup } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { orchestratorTurnBlock } from '../../src/node/project-orchestrators.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

function makeLedgerProxy(delegations = []) {
  let taskSeq = 0;
  return {
    requestFromChild: async (server, _method, payload) => {
      if (server === 'project-graph') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
      }
      if (server !== 'agent-pool' || payload?.name === 'release_slot') {
        return { content: [{ type: 'text', text: 'ok' }] };
      }
      if (payload?.name === 'delegate_task') delegations.push(payload.arguments);
      taskSeq += 1;
      return { content: [{ type: 'text', text: `Started task ${String(taskSeq).padStart(8, '0')}-0000-4000-8000-000000000000` }] };
    },
    chatWsServer: { taskChatMap: new Map() },
  };
}

describe('stage role admission', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-role-admission-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeService(delegations = [], options = {}) {
    let service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: makeLedgerProxy(delegations),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      ...options,
    });
    service.updateWorkflowBoard({
      patch: { automation: { globalParallelLimit: 999 } },
      actor: 'test',
      reason: 'test: ledger is the capacity authority',
    });
    service.updateWorkflowColumn({
      columnId: 'in-progress',
      patch: { automation: { parallelLimit: 999 } },
      actor: 'test',
      reason: 'test: ledger is the capacity authority',
    });
    return service;
  }

  // The live board's Design stage: an execute column entered from ready and leaving only to rejected.
  // Written as one revision because the graph validator refuses a column with no outbound edge.
  function addDesignStage(service) {
    let board = service.ensureBoard();
    let design = {
      id: 'design',
      title: 'Design',
      automation: { trigger: 'lease_required', action: 'execute', mode: 'gated', agents: ['ui-designer'] },
    };
    let inProgress = board.columns.findIndex(column => column.id === 'in-progress');
    sg.merge(`workflowBoards/${board.id}`, {
      columns: [...board.columns.slice(0, inProgress), design, ...board.columns.slice(inProgress)],
      transitions: [
        ...board.transitions,
        { from: 'ready', to: 'design', gates: ['has_owner_and_acceptance', 'no_active_blocker'] },
        { from: 'design', to: 'rejected', gates: [] },
      ],
      version: board.version + 1,
    });
  }

  function makeExecuteCard(service, title, roleChoice = null, columnId = 'in-progress', resourceGroup = 'impl') {
    let card = service.createOrUpdateCard({
      title,
      body: 'Execute stage work item.',
      columnId,
      projectId: `project-${title}`,
      domain: 'backend',
      owner: 'backend-engineer',
      assignedAgent: 'backend-engineer',
      resourceGroup,
      acceptanceCriteria: ['Admitted by the scheduler'],
      actor: 'test',
    }).card;
    if (roleChoice) {
      service.updateWorkItem({ cardId: card.id, patch: { metadata: { roleChoice } } }, {});
    }
    return card.id;
  }

  function queueEntriesFor(cardId) {
    return Object.values(sg.get('workflowQueueEntries') || {}).filter(entry => entry.cardId === cardId);
  }

  it('refuses the orchestrator role as an executor: the card gets a named rework failure and later entries still admit', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let refusedId = makeExecuteCard(service, 'orchestrator-executes');
    sg.merge(`workflowCards/${refusedId}`, {
      metadata: {
        ...service.getCard(refusedId).metadata,
        roleChoice: {
          execute: {
            agent: 'orchestrator',
            reason: 'small change',
          },
        },
      },
    });
    let laterId = makeExecuteCard(service, 'later');
    service.enqueueWorkItem(board, service.getCard(refusedId), {});
    service.enqueueWorkItem(board, service.getCard(laterId), {});

    let drain = await service.drainWorkflowQueue(board.id, {});

    let refused = service.getCard(refusedId);
    assert.equal(refused.lifecycle, 'idle');
    assert.equal(refused.metadata.escalation.lastEscalation.kind, 'rework');
    assert.match(refused.metadata.escalation.lastEscalation.detail, /role_not_in_pool/);
    assert.deepEqual(queueEntriesFor(refusedId), []);
    let failure = drain.skipped.find(item => item.cardId === refusedId);
    assert.equal(failure.failed, true);
    assert.equal(failure.reason, 'role_not_in_pool');
    assert.equal(service.getCard(laterId).lifecycle, 'running');
  });

  it('the orchestrator executor choice wins over the assigned agent and the run records orchestrator as its source', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'chosen', { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } });
    service.enqueueWorkItem(board, service.getCard(cardId), {});

    let drain = await service.drainWorkflowQueue(board.id, {});

    let admitted = drain.admitted.find(item => item.cardId === cardId);
    assert.equal(admitted.agent, 'ui-engineer');
    assert.equal(admitted.result.run.roleRouting.source, 'orchestrator');
    assert.equal(admitted.result.run.roleRouting.agent, 'ui-engineer');
  });

  it('allows only a reasoned execute choice within the card group and delivers it to the pool', async () => {
    let requests = [];
    let service = makeService(requests);
    let cardId = makeExecuteCard(service, 'model-choice', { execute: { agent: 'ui-engineer', reason: 'Layout' } });
    let profile = { provider: 'codex', model: 'fixture', reasoningEffort: 'low' };
    let base = { ...profile, model: 'other' };
    createGroup(tmpDir, {
      name: 'impl',
      roles: { execute: base, 'in-progress': { profiles: [profile] } },
    });
    let choose = execute => service.updateWorkItem({ cardId, patch: { metadata: { modelChoice: { execute } } } }, {});
    let choice = { ...profile, reason: 'Small layout change' };
    assert.throws(() => choose(profile), /reason/);
    assert.throws(() => choose({ ...base, reason: 'Wrong column' }), /group/);
    assert.throws(() => choose({ ...choice, reasoningEffort: 'high' }), /group/);
    assert.throws(() => choose({ ...choice, model: 'outside' }), /group/);
    choose(choice);
    let card = service.getCard(cardId);
    assert.equal(card.metadata.roleChoice.execute.agent, 'ui-engineer');
    let board = service.ensureBoard();
    service.enqueueWorkItem(board, card, {});
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(requests[0].resource_group_role, 'in-progress');
    assert.deepEqual(requests[0].resource_group_choice, choice);
  });

  describe('a group binding named like the execute role', () => {
    let column = { provider: 'codex', model: 'column-model', reasoningEffort: 'low' };
    let design = { provider: 'codex', model: 'design-model', reasoningEffort: 'medium' };
    let spare = { ...design, model: 'design-spare' };
    let designRole = { agent: 'ui-engineer', reason: 'Design concept' };

    function bindGroup(profiles = [design, spare]) {
      createGroup(tmpDir, {
        name: 'impl',
        roles: {
          execute: { ...column, model: 'stage-model' },
          orchestrate: { ...column, model: 'planner' },
          'in-progress': { profiles: [column] },
          ...(profiles ? { 'ui-engineer': { profiles } } : {}),
        },
      });
    }

    function patch(service, cardId, metadata) {
      return service.updateWorkItem({ cardId, patch: { metadata } }, {});
    }

    it('decides the routes and the allowed model choice, else the column does', async () => {
      let requests = [];
      let service = makeService(requests);
      let board = service.ensureBoard();
      bindGroup();
      let start = async cardId => {
        service.enqueueWorkItem(board, service.getCard(cardId), {});
        await service.drainWorkflowQueue(board.id, {});
        let request = requests.at(-1);
        return [request.agent_slug, ...request.resource_group_routes.map(route => route.model)];
      };
      let designed = makeExecuteCard(service, 'designed', { execute: designRole });
      assert.deepEqual(await start(designed), ['ui-engineer', 'design-model', 'design-spare']);
      assert.deepEqual(await start(makeExecuteCard(service, 'plain')), ['backend-engineer', 'column-model']);

      let cardId = makeExecuteCard(service, 'chosen');
      let choice = { ...design, reason: 'Design concept' };
      assert.throws(() => patch(service, cardId, { modelChoice: { execute: choice } }), /"in-progress" binding: .*column-model/);
      patch(service, cardId, { roleChoice: { execute: designRole }, modelChoice: { execute: choice } });
      assert.throws(() => patch(service, cardId, { modelChoice: { execute: { ...column, reason: 'Cheap' } } }), /"ui-engineer" binding: .*design-spare/);
      assert.throws(
        () => patch(service, cardId, { roleChoice: { execute: { agent: 'backend-engineer', reason: 'API' } } }),
        /"in-progress" binding/,
        'the stored model does not fit the new role',
      );
      assert.equal(service.getCard(cardId).metadata.roleChoice.execute.agent, 'ui-engineer');
      patch(service, cardId, { modelChoice: { execute: { ...spare, reason: 'Second look' } } });
      await start(cardId);
      assert.equal(requests.at(-1).resource_group_choice.model, 'design-spare');
    });

    it('uses the new host group for an unbound card and keeps the explicit group of another card', async t => {
      let config = path.join(tmpDir, 'agent-portal.json');
      for (let [key, value] of Object.entries({ PORTAL_CONFIG_PATH: config, AGENT_PORTAL_CONFIG_DIR: tmpDir })) {
        let previous = process.env[key];
        t.after(() => {
          if (previous === undefined) delete process.env[key];
          else process.env[key] = previous;
        });
        process.env[key] = value;
      }
      let activate = activeResourceGroup => fs.writeFileSync(config, JSON.stringify({ agentPortal: { activeResourceGroup } }));
      bindGroup();
      createGroup(tmpDir, { name: 'alternate', roles: { 'ui-engineer': { profiles: [spare] } } });
      activate('impl');
      let requests = [];
      let service = makeService(requests);
      let board = service.ensureBoard();
      let host = makeExecuteCard(service, 'host-choice', { execute: designRole }, 'in-progress', null);
      let fixed = makeExecuteCard(service, 'fixed-choice', { execute: designRole });
      let execute = { ...design, reason: 'Design concept' };
      for (let id of [host, fixed]) {
        patch(service, id, { modelChoice: { execute } });
        assert.equal(service.getCard(id).metadata.modelChoice.execute.model, design.model);
      }
      assert.equal(service.getCard(host).resourceGroup, null);
      assert.equal(service.getCard(fixed).resourceGroup, 'impl');
      assert.equal(service.getCard(host).metadata.modelChoice.execute.hostGroup, 'impl');
      let forged = { ...execute, hostGroup: 'alternate' };
      let raw = service.createOrUpdateCard({
        title: 'Unverified choice', columnId: 'in-progress', metadata: { modelChoice: { execute: forged } },
      }).card;
      assert.equal(raw.metadata.modelChoice.execute.hostGroup, undefined);
      activate('alternate');
      for (let id of [host, fixed]) {
        service.enqueueWorkItem(board, service.getCard(id), {});
        await service.drainWorkflowQueue(board.id, {});
      }
      assert.deepEqual(requests.map(request => request.stage), ['execute', 'execute']);
      assert.equal(requests[0].resource_group, 'alternate');
      assert.deepEqual(requests[0].resource_group_routes.map(route => route.model), [spare.model]);
      assert.equal(requests[0].resource_group_choice, undefined);
      assert.equal(requests[1].resource_group, 'impl');
      assert.deepEqual(requests[1].resource_group_choice, execute);

      let delegated = makeExecuteCard(service, 'column-choice', { execute: designRole }, 'in-progress', null);
      service.updateWorkflowColumn({
        columnId: 'in-progress', patch: { automation: { resourceGroup: 'impl' } }, actor: 'test', reason: 'Column group',
      });
      patch(service, delegated, { modelChoice: { execute } });
      assert.equal(service.getCard(delegated).metadata.modelChoice.execute.hostGroup, undefined);
      service.enqueueWorkItem(service.ensureBoard(), service.getCard(delegated), {});
      await service.drainWorkflowQueue(board.id, {});
      assert.equal(requests.at(-1).resource_group, 'impl');
      assert.deepEqual(requests.at(-1).resource_group_choice, execute);
      assert.equal(requests.length, 3);
    });

    it('returns a stored model the group no longer allows to the orchestrator with the reason', async () => {
      let requests = [];
      let service = makeService(requests);
      let board = service.ensureBoard();
      bindGroup();
      let cardId = makeExecuteCard(service, 'edited-group', { execute: designRole });
      patch(service, cardId, { modelChoice: { execute: { ...design, reason: 'Design concept' } } });
      bindGroup([spare]);
      service.enqueueWorkItem(board, service.getCard(cardId), {});
      await service.drainWorkflowQueue(board.id, {});
      let { metadata } = service.getCard(cardId);
      assert.equal(requests.length, 0);
      assert.equal(metadata.orchestratorReturns.cause, 'route_refused');
      assert.match(metadata.routeRefusal.message, /"ui-engineer" binding: .*design-spare/);
      assert.match(metadata.escalation.lastEscalation.detail, /choose the model again/);
      let wake = async () => {
        await service.reconcileWorkflowEscalations({ boardId: board.id });
        await service.drainWorkflowQueue(board.id, {});
      };
      await wake();
      assert.equal(requests.length, 1, 'the refusal reaches the orchestrator without advancing the clock');
      assert.equal(requests[0].stage, 'orchestrate');
      assert.match(requests[0].prompt, /choose the model again/);
      await wake();
      assert.equal(requests.length, 1, 'another poll does not repeat the handoff');
      assert.deepEqual(queueEntriesFor(cardId), []);
    });

    for (let changed of [true, false]) {
      it(`reuses an unstarted plan only for a corrected route (changed: ${changed})`, async () => {
        let requests = [];
        let service = makeService(requests);
        let board = service.ensureBoard();
        bindGroup();
        let cardId = makeExecuteCard(service, 'same-plan', { execute: designRole }, 'ready');
        patch(service, cardId, { modelChoice: { execute: { ...design, reason: 'Layout' } } });
        let latest = () => Object.values(sg.get('workflowRuns')).filter(run => run.cardId === cardId).at(-1);
        let handoff = async () => {
          let run = latest();
          assert.equal(run.roleRouting.stage, 'orchestrate');
          let id = run.taskIds[0];
          let answer = 'Correct the layout.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute';
          let task = { id, status: 'completed', completedAt: now++, events: [{ text: answer }] };
          await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map([[id, task]]));
          await service.drainWorkflowQueue(board.id, {});
        };
        service.enqueueWorkItem(board, service.getCard(cardId), {});
        await service.drainWorkflowQueue(board.id, {});
        bindGroup([spare]);
        await handoff();
        assert.equal(latest().routing?.kind, 'model_choice');
        assert.ok(service.getCard(cardId).metadata.plan.refusedModel);
        await service.reconcileWorkflowEscalations({ boardId: board.id });
        await service.drainWorkflowQueue(board.id, {});
        bindGroup();
        let execute = { ...(changed ? spare : design), reason: 'New explanation' };
        patch(service, cardId, { modelChoice: { execute } });
        await handoff();
        if (!changed) {
          assert.deepEqual(requests.map(item => item.stage), ['orchestrate', 'orchestrate']);
          return;
        }
        assert.deepEqual(requests.map(item => item.stage), ['orchestrate', 'orchestrate', 'execute']);
        assert.equal(requests.at(-1).resource_group_choice.model, spare.model);
        assert.equal(service.getCard(cardId).metadata.plan.refusedModel, undefined);
      });
    }

    it('is shown to the orchestrator with its role, and only when the group has one', async () => {
      for (let profiles of [[design], null]) {
        let requests = [];
        let service = makeService(requests);
        let board = service.ensureBoard();
        bindGroup(profiles);
        let cardId = makeExecuteCard(service, profiles ? 'shown' : 'hidden', null, 'ready');
        service.enqueueWorkItem(board, service.getCard(cardId), {});
        await service.drainWorkflowQueue(board.id, {});
        let { prompt } = requests.at(-1);
        assert.ok(prompt.includes(JSON.stringify([column])));
        assert.equal(prompt.includes(JSON.stringify({ 'ui-engineer': [design] })), Boolean(profiles));
        assert.equal(/own routes/.test(prompt), Boolean(profiles));
      }
    });
  });

  it('a role choice patch keeps the card escalation, skill selections and subscription', () => {
    let service = makeService();
    let cardId = makeExecuteCard(service, 'keeps-metadata');
    let escalation = { lastEscalation: { kind: 'rework', detail: 'Audit finding: the empty state is missing.' } };
    let skillSelections = { selected: ['code-style'] };
    let subscription = { kind: 'orchestrator-return' };
    sg.merge(`workflowCards/${cardId}`, {
      metadata: { ...service.getCard(cardId).metadata, escalation, skillSelections, subscription },
    });

    service.updateWorkItem({
      cardId,
      patch: { metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } } } },
    }, {});

    let metadata = service.getCard(cardId).metadata;
    assert.deepEqual(metadata.escalation, escalation);
    assert.deepEqual(metadata.skillSelections, skillSelections);
    assert.deepEqual(metadata.subscription, subscription);
    assert.equal(metadata.roleChoice.execute.agent, 'ui-engineer');
  });

  it('a rework resumes the previous executor session and sends a delta brief with the rework trigger', async () => {
    let delegations = [];
    let service = makeService(delegations);
    let board = service.ensureBoard();
    let route = { provider: 'codex', model: 'fixture' };
    createGroup(tmpDir, { name: 'impl', roles: { execute: route } });
    let cardId = makeExecuteCard(service, 'reworked');
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let first = await service.drainWorkflowQueue(board.id, {});
    let firstRunId = first.admitted.find(item => item.cardId === cardId).result.run.id;
    let chatId = service.getCard(cardId).entityRefs.chatId;
    sg.updateChatSession(chatId, 'session-first');
    let auditChat = sg.createChat({ name: 'audit' }, 'test');
    sg.appendChatMessage(auditChat.id, {
      role: 'agent',
      taskId: 'audit-task',
      text: 'Audit finding: the empty state is missing.\nCOMPLETION_PROOF: FAIL',
    });
    sg.commit([{
      op: 'set',
      path: 'workflowRuns/run-audit',
      value: normalizeWorkflowRunInput({
        id: 'run-audit',
        boardId: board.id,
        cardId,
        status: 'completed',
        taskIds: ['audit-task'],
        chatId: auditChat.id,
        startedAt: 5000,
        roleRouting: { stage: 'audit', agent: 'code-reviewer', source: 'fallback', reason: 'test' },
      }, { id: 'run-audit', now: 5000 }),
    }], 'test');
    sg.merge(`workflowRuns/${firstRunId}`, { status: 'completed', routing: route });
    let returned = service.getCard(cardId);
    sg.merge(`workflowCards/${cardId}`, {
      lifecycle: 'idle',
      metadata: {
        ...returned.metadata,
        escalation: { lastEscalation: { kind: 'rework', detail: 'Admission of card reworked.' } },
      },
    });
    assert.equal(delegations[0].session_id, undefined);

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, 'session-first');
    assert.deepEqual(sg.get(`runPreparations/${chatId}`).triggers, ['rework', 'resume']);
    assert.match(rework.prompt, /Audit finding: the empty state is missing\./);
    assert.doesNotMatch(rework.prompt, /Execute stage work item\./);
  });

  it('an orchestrator update_item with the role choice under patch.metadata is stored and routes the next stage', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'tool-shaped');

    let result = await handleWorkflowBoardTool({}, 'workflow_board', {
      action: 'update_item',
      boardId: board.id,
      cardId,
      patch: { metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } } } },
    }, 'orchestrator', { workflowService: service });

    assert.equal(JSON.parse(result.content[0].text).ok, true);
    assert.equal(service.getCard(cardId).metadata.roleChoice.execute.agent, 'ui-engineer');
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});
    let admitted = drain.admitted.find(item => item.cardId === cardId);
    assert.equal(admitted.agent, 'ui-engineer');
    assert.equal(admitted.result.run.roleRouting.source, 'orchestrator');
  });

  it('a role the catalog does not name is refused on save, and a known role outside the pool is not', async () => {
    let choose = async (service, cardId, agent) => {
      let result = await handleWorkflowBoardTool({}, 'workflow_board', {
        action: 'update_item',
        boardId: service.ensureBoard().id,
        cardId,
        patch: { metadata: { roleChoice: { execute: { agent, reason: 'Fits the work' } } } },
      }, 'orchestrator', { workflowService: service });
      return JSON.parse(result.content[0].text);
    };
    let service = makeService([], { listRoles: async () => ['orchestrator', 'data-analyst'] });
    let cardId = makeExecuteCard(service, 'unknown-role');
    for (let agent of ['no-such-role', 'main', 'Orchestrator']) {
      let payload = await choose(service, cardId, agent);
      assert.equal(payload.ok, false, agent);
      assert.match(payload.error, new RegExp(agent));
      assert.equal(service.getCard(cardId).metadata.roleChoice, undefined);
    }
    assert.equal((await choose(service, cardId, 'data-analyst')).ok, true);
    assert.equal(service.getCard(cardId).metadata.roleChoice.execute.agent, 'data-analyst');

    let withoutCatalog = makeService([], { listRoles: async () => [] });
    assert.equal((await choose(withoutCatalog, cardId, 'no-such-role')).ok, true, 'an unreadable catalog refuses nothing');
  });

  it('an update_item that puts the role choice at the top level is refused with the patch path and stores nothing', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'top-level-metadata');

    let result = await handleWorkflowBoardTool({}, 'workflow_board', {
      action: 'update_item',
      boardId: board.id,
      cardId,
      metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } } },
    }, 'orchestrator', { workflowService: service });

    let payload = JSON.parse(result.content[0].text);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /patch\.metadata\.roleChoice/);
    assert.equal(service.getCard(cardId).metadata.roleChoice, undefined);
  });

  it('an execute card whose chosen role only the Design column connects starts its run in Design', async () => {
    let service = makeService();
    addDesignStage(service);
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'designer', { execute: { agent: 'ui-designer', reason: 'Layout work' } }, 'design');
    service.enqueueWorkItem(board, service.getCard(cardId), {});

    let drain = await service.drainWorkflowQueue(board.id, {});

    let admitted = drain.admitted.find(item => item.cardId === cardId);
    assert.equal(admitted.agent, 'ui-designer');
    assert.equal(service.getCard(cardId).columnId, 'design');
    assert.equal(admitted.result.run.roleRouting.source, 'orchestrator');
  });

  it('an execute card with ui-engineer or without a role choice still starts in In Progress when Design exists', async () => {
    let service = makeService();
    addDesignStage(service);
    let board = service.ensureBoard();
    let engineerId = makeExecuteCard(service, 'engineer', { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } });
    let plainId = makeExecuteCard(service, 'plain');
    service.enqueueWorkItem(board, service.getCard(engineerId), {});
    service.enqueueWorkItem(board, service.getCard(plainId), {});

    let drain = await service.drainWorkflowQueue(board.id, {});

    assert.equal(drain.admitted.find(item => item.cardId === engineerId).agent, 'ui-engineer');
    assert.equal(drain.admitted.find(item => item.cardId === plainId).agent !== undefined, true);
    assert.equal(service.getCard(engineerId).columnId, 'in-progress');
    assert.equal(service.getCard(plainId).columnId, 'in-progress');
  });

  it('saves an execute role on a backlog or needs-decision card that the orchestrate column connects', () => {
    let service = makeService();
    addDesignStage(service);
    let backlogId = makeExecuteCard(service, 'backlog-designer', { execute: { agent: 'ui-designer', reason: 'Layout work' } }, 'backlog');
    let decisionId = makeExecuteCard(service, 'decision-engineer', { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } }, 'needs-decision');
    assert.equal(service.getCard(backlogId).metadata.roleChoice.execute.agent, 'ui-designer');
    assert.equal(service.getCard(decisionId).metadata.roleChoice.execute.agent, 'ui-engineer');
  });

  it('saves a role that only a declared edge from the resting column reaches on a board without an orchestrate column', () => {
    let service = makeService();
    let board = service.ensureBoard();
    let columns = board.columns.map(column => (column.automation?.action === 'orchestrate'
      ? { ...column, automation: { ...column.automation, action: 'manual' } }
      : column));
    sg.merge(`workflowBoards/${board.id}`, {
      columns: [...columns, {
        id: 'review-build',
        title: 'Review build',
        automation: { trigger: 'lease_required', action: 'execute', mode: 'gated', agents: ['tooling-engineer'] },
      }],
      transitions: [...board.transitions, { from: 'in-progress', to: 'review-build', gates: ['no_active_blocker'] }],
      version: board.version + 1,
    });
    let cardId = makeExecuteCard(service, 'custom-route', null, 'in-progress');
    service.updateWorkItem({
      cardId,
      patch: { metadata: { roleChoice: { execute: { agent: 'tooling-engineer', reason: 'Build tooling change' } } } },
    }, {});
    assert.equal(service.getCard(cardId).metadata.roleChoice.execute.agent, 'tooling-engineer');
  });

  it('runs a specialist the In Progress column does not connect, without moving the card to another column', async () => {
    let service = makeService();
    addDesignStage(service);
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'designer-in-progress', {
      execute: {
        agent: 'ui-designer',
        reason: 'Layout work',
      },
    });
    service.enqueueWorkItem(board, service.getCard(cardId), {});

    let drain = await service.drainWorkflowQueue(board.id, {});

    assert.equal(drain.admitted.find(item => item.cardId === cardId).agent, 'ui-designer');
    assert.equal(service.getCard(cardId).columnId, 'in-progress');
  });

  it('refuses the orchestrator role as an executor on save and an auditor the audit column does not connect at the audit', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'no-self-execution');

    let result = await handleWorkflowBoardTool({}, 'workflow_board', {
      action: 'update_item',
      boardId: board.id,
      cardId,
      patch: { metadata: { roleChoice: { execute: { agent: 'orchestrator', reason: 'Small change' } } } },
    }, 'orchestrator', { workflowService: service });

    let payload = JSON.parse(result.content[0].text);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /role_not_in_pool/);
    assert.equal(service.getCard(cardId).metadata.roleChoice, undefined);

    sg.merge(`workflowCards/${cardId}`, { columnId: 'quality-audit' });
    service.updateWorkItem({
      cardId,
      patch: { metadata: { roleChoice: { audit: { agent: 'ui-designer', reason: 'Reviews the layout' } } } },
    }, {});
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.skipped.find(item => item.cardId === cardId).reason, 'role_not_in_pool');
  });

  it('a finished Design card reaches Quality Audit only through a declared gated transition', async () => {
    let service = makeService();
    addDesignStage(service);
    let cardId = makeExecuteCard(service, 'design-audit', null, 'design');

    let undeclared = await service.requestWorkflowTransition({
      cardId, toColumnId: 'quality-audit', reason: 'Design finished',
    }, {});
    assert.equal(undeclared.status, 'blocked');
    assert.equal(undeclared.gateResult.failures[0].gate, 'transition_allowed');
    assert.match(undeclared.gateResult.failures[0].reason, /design -> quality-audit is not allowed/);
    assert.equal(service.getCard(cardId).columnId, 'design');

    let edge = service.defineWorkflowTransition({
      boardId: service.ensureBoard().id, from: 'design', to: 'quality-audit', gates: ['no_active_blocker'],
    }, {});
    assert.equal(edge.ok, true);
    sg.merge(`workflowCards/${cardId}`, { blockers: [{ id: 'blocker-1', reason: 'Open dependency' }] });
    let blocked = await service.requestWorkflowTransition({
      cardId, toColumnId: 'quality-audit', reason: 'Design finished',
    }, {});
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.gateResult.failures[0].gate, 'no_active_blocker');
    assert.equal(service.getCard(cardId).columnId, 'design');
    sg.merge(`workflowCards/${cardId}`, { blockers: [] });
    let declared = await service.requestWorkflowTransition({
      cardId, toColumnId: 'quality-audit', reason: 'Design finished',
    }, {});
    assert.equal(declared.gateResult.ok, true, JSON.stringify(declared.gateResult));
    assert.equal(service.getCard(cardId).columnId, 'quality-audit');
  });

  it('the orchestrator turn tells the orchestrator the role choice shape the board stores', () => {
    let block = orchestratorTurnBlock({ projectId: 'project-x', cwd: '/tmp/project-x' });

    assert.match(block, /`workflow_board` `update_item` with `patch: \{ metadata: \{ roleChoice: \{ execute: \{ agent, reason \}, audit: \{ agent, reason \} \} \} \}`/);
    assert.doesNotMatch(block, /update_item` with `metadata:/);
  });
});
