import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';
import { prepareOrchestratorTurn } from '../../src/node/orchestration/turn-context.js';

it('routes a global turn to two registered project sessions and restores their outcomes to MAIN', async () => {
  let { service, sg, dir, pool, finish, runOf, close, remove } = createBoardHarness();
  try {
    let projects = ['shop', 'docs'];
    for (let id of projects) {
      let cwd = path.join(dir, id);
      fs.mkdirSync(cwd);
      sg.commit([{ op: 'set', path: 'projects/' + id, value: { name: id, path: cwd } }], 'test');
    }
    let automation = { coordinator: 'main', consultation: 'Check the owner brief', escalation: 'Report conflicts' };
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation } });
    let contract = { owner: 'orchestrator', acceptanceCriteria: ['Report evidence'], columnId: 'ready' };
    let result = await service.createWorkItem({ ...contract, id: 'request', title: 'Coordinate release' });
    assert.equal(result.ok, true);
    let main = service.orchestration.main();
    assert.equal(runOf('request')?.sessionChatId, main?.chatId);
    assert.equal(runOf('request').projectOrchestrator, 'main');
    assert.match(pool.calls[0].prompt, /Check the owner brief/);
    assert.match(pool.calls[0].prompt, /Report conflicts/);
    assert.match(pool.calls[0].system_prompt, /You are MAIN/);
    let childItems = projects.map(projectId => ({ ...contract, projectId, id: projectId, title: 'Prepare ' + projectId }));
    await assert.rejects(service.decomposeWorkItem({
      cardId: 'request', childItems: [...childItems, { title: 'Unknown', projectId: 'unknown' }],
    }), /Resolve the child project/);
    assert.equal(sg.get('workflowCards/shop') ?? null, null);
    await service.decomposeWorkItem({ cardId: 'request', childItems });
    await finish('request', 'WAIT_FOR: shop, docs | project results\nWORKFLOW_RESULT: completed');
    for (let id of projects) {
      let card = service.getCard(id);
      assert.equal(card.projectId, id);
      assert.equal(card.cwd, path.join(dir, id));
      assert.equal(sg.getChat(runOf(id).sessionChatId).projectId, id);
      await finish(id, id + ' verified\nWORKFLOW_RESULT: completed');
    }
    let parent = service.getCard('request');
    assert.equal(parent.columnId, 'ready');
    let results = parent.metadata.returns.filter(event => event.routed).map(event => event.payload.fromCardId);
    assert.deepEqual(results.sort(), [...projects].sort());
    await close();
    ({ service, sg, pool, runOf, close } = createBoardHarness({ dir, load: true }));
    assert.equal(service.orchestration.main().chatId, main.chatId);
    await service.orchestrateWorkItem({ cardId: 'request' });
    assert.equal(runOf('request').sessionChatId, main.chatId);
    assert.equal(pool.calls.length, 1);
    assert.match(pool.calls[0].system_prompt, /You are MAIN/);
    let args = { prompt: 'Summarize the outcome', session_id: 'resume' };
    let { turnContext } = prepareOrchestratorTurn({ stateGraph: sg, orchestration: service.orchestration, chatId: main.chatId, args });
    assert.equal(turnContext.scope, 'main');
    for (let id of projects) assert.ok(args.prompt.includes(runOf(id).id), args.prompt);
  } finally {
    await close();
    remove();
  }
});

it('uses the selected execution edge and preserves its gates when adding a parallel stage', async () => {
  let { service, board, finish, close, remove } = createBoardHarness();
  try {
    let configured = service.defineWorkflowColumn({
      columnId: 'execute-api', parallelTo: 'in-progress', expectedVersion: service.ensureBoard().version,
    });
    assert.equal(configured.ok, true, JSON.stringify(configured.failures));
    let edge = configured.board.transitions.find(item => item.from === 'ready' && item.to === 'execute-api');
    assert.deepEqual(edge.gates, board.transitions.find(item => item.from === 'ready' && item.to === 'in-progress').gates);
    let choose = executionTarget => service.updateWorkflowColumn({ columnId: 'ready', automation: { executionTarget } });
    assert.throws(() => choose('done'), /declared transition/);
    choose('execute-api');
    let result = await service.createWorkItem({
      title: 'Plan API', columnId: 'ready', projectId: 'api', owner: 'orchestrator', acceptanceCriteria: ['API works'],
    });
    assert.equal(result.card.columnId, 'ready');
    await finish(result.card.id, 'Plan API.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    assert.equal(service.getCard(result.card.id).columnId, 'execute-api');
  } finally {
    await close();
    remove();
  }
});

it('binds tracker remotes only to a unique approved checkout before creating a card', async () => {
  let { service, sg, dir, close, remove } = createBoardHarness();
  try {
    let origin = 'https://example.invalid/team/shop.git';
    let cwd = path.join(dir, 'shop');
    fs.mkdirSync(cwd);
    execFileSync('git', ['init', '-q'], { cwd });
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd });
    sg.commit([{ op: 'set', path: 'projects/shop', value: { name: 'Shop', path: cwd } }], 'test');
    let dispatcher = createBoardDispatcher({
      service, sourceId: 'fixture', allowedProjectRoots: [cwd], cardFields: { repository: 'Repo', project: 'Project' },
    });
    let task = { taskId: 'shop', status: 'New', title: 'Check', fields: { Repo: origin } };
    await dispatcher.start(task);
    assert.equal(service.getCard('tracker-shop').projectId, 'shop');
    await assert.rejects(dispatcher.start({ ...task, taskId: 'other', fields: { Repo: origin, Project: 'Docs' } }), /conflicting/);
    await assert.rejects(dispatcher.start({ ...task, taskId: 'foreign', fields: { Repo: origin + 'x' } }), /approved/);
    assert.equal(sg.get('workflowCards/tracker-other') ?? null, null);
  } finally {
    await close();
    remove();
  }
});
