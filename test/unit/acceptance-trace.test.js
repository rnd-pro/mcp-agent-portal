import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { evaluateHostAdmission } from '../../packages/agent-pool-mcp/src/runner/host-admission.js';
import { claudeRunGuard, decideToolUse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { checkpointPromptBlock } from '../../src/node/orchestration/turn-context.js';
import { projectOrchestratorKey } from '../../src/node/project-orchestrators.js';
import { agentPrincipal } from '../../src/node/server/principal.js';

const ROWS = [
  {
    id: 'T-1',
    title: 'Ship the pricing page',
    description: 'Monthly prices.',
    acceptance: 'Monthly prices are shown',
    project: 'site',
  },
  {
    id: 'T-2',
    title: 'Fix the footer',
    description: 'Align it.',
    project: 'site',
  },
  {
    id: 'T-3',
    title: 'Draft idea',
    status: 'Draft',
    project: 'docs',
  },
  {
    id: 'T-4',
    title: 'Rotate the logs',
    status: 'Draft',
    project: 'ops',
  },
];

// The 4G acceptance trace (revision 6) on an isolated home: a JSON task file in the shape of the TEST
// tracker, the real board, MAIN, project orchestrators and tracker queue, and an Agent Pool stub whose
// admission answers come from Agent Pool's own admission code. One task goes from its status event
// through MAIN, the project session, Project Graph, execution, the callbacks, acceptance and the result
// on its row, with the disruptive cases on the way. No model runs: `pool.calls` are the model runs a
// real pool would have started, so idle spend shows as an unexpected call.
describe('4G acceptance trace (isolated)', () => {
  let configDir;
  let previousConfigPath;
  let repo;
  let h;
  let trace = [];
  let quotaWindow = { rejected: false };
  let stops = [];
  let runsBeforeRestart = new Set();

  let step = (name, detail) => trace.push(`${name}: ${detail}`);
  let journalIds = () => harnessEvents().map(event => event.id);
  let harnessEvents = () => h.events();
  let open = cardId => h.service.getCard(cardId);
  let availabilityFile = () => process.env.AGENT_POOL_AVAILABILITY_FILE;

  function wirePool(harness) {
    let base = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (payload?.name === 'finish_task') stops.push(payload.arguments.task_id);
      let route = payload?.arguments?.route;
      let provider = route?.provider ?? 'claude';
      if (server === 'agent-pool' && payload?.name === 'delegate_task' && !route?.refused && (quotaWindow.rejected || provider !== 'claude')) {
        // Agent Pool's own admission decision: a disabled provider is refused for good, a used-up
        // quota window is a wait. Both decide before the host load is read, and nothing starts.
        let decision = evaluateHostAdmission({ provider, now: harness.clock.value });
        if (decision.admitted) return base(server, method, payload, timeout);
        return {
          isError: true,
          content: [{ type: 'text', text: decision.message }],
          structuredContent: { admission: { notStarted: true, ...decision } },
        };
      }
      return base(server, method, payload, timeout);
    };
    return harness;
  }

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({
      agentPortal: {
        modelRouting: {
          readOnlyStages: [
            'audit',
          ],
          projects: {
            ops: {
              provider: 'codex',
            },
          },
        },
      },
    }));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-repo-'));
    let git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
    git(['init', '-q', '-b', 'main']);
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'prices.js'), 'export function monthlyPrice(plan) {\n  return plan.monthly;\n}\n');
    fs.writeFileSync(path.join(repo, 'src', 'page.js'), "import { monthlyPrice } from './prices.js';\n\nexport function render(plan) {\n  return `${monthlyPrice(plan)} per month`;\n}\n");
    git(['add', '-A']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
    h = wirePool(createTrackerHarness({ rows: ROWS }));
  });

  afterEach((t) => {
    for (let line of trace.splice(0)) t.diagnostic(line);
  });

  after(async () => {
    await h.close();
    h.remove();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(availabilityFile(), { force: true });
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('status event: MAIN takes the row once and ends its turn after the durable submission (4F.6)', async () => {
    let first = await h.poll();
    assert.deepEqual(first.claimed.map(item => item.taskId), ['T-1', 'T-2']);
    assert.deepEqual(h.records('intake', 'tracker-t-1').map(record => `${record.kind}@${record.revision}`), ['ready@1']);
    assert.equal(h.events(event => event.cardId === 'tracker-t-3').length, 0, 'the draft row starts nothing');
    let run = h.runOf('tracker-t-1');
    // MAIN's intake is deterministic; the only model run is the project session's orchestrate turn, and
    // the poll returned while it runs: the submission is durable (run, task ids, pending callback).
    assert.deepEqual([run.status, run.routing.stage, Boolean(run.projectOrchestrator), run.taskIds.length], ['running', 'orchestrate', true, 1]);
    let main = h.service.orchestration.checkpoints.get('main');
    assert.equal(main.commitments.find(item => item.key === 'deliver:T-1').status, 'open');
    let site = h.service.orchestration.checkpoints.get(projectOrchestratorKey({ projectId: 'site' }));
    assert.ok(site.pendingCallbacks.some(item => item.runId === run.id), 'the project session awaits the callback, it does not poll');
    assert.equal(h.row('T-1').status, 'In progress');
    step('status event', `T-1 claimed, MAIN intake ready@1, project session turn ${run.id} submitted (task ${run.taskIds[0]}), poll returned while it runs`);
  });

  it('contention: a second card of the same project waits for the project session', async () => {
    let waiting = h.service.cardWaiting('tracker-t-2');
    assert.equal(h.runOf('tracker-t-2'), null, 'no second turn of the site session');
    assert.equal(waiting?.cause ?? waiting?.reason, 'orchestrator_busy');
    assert.equal(waiting.waitClass, 'orchestrator');
    assert.equal(h.pool.calls.length, 1);
    step('contention', `T-2 waits (${waiting.reason}/${waiting.cause}, class ${waiting.waitClass}) while T-1 holds the site session`);
  });

  it('ignored draft and self-update: the queue writes trigger nothing', async () => {
    let before = journalIds().length;
    let quiet = await h.settle();
    assert.deepEqual(quiet.events, []);
    assert.equal(journalIds().length, before);
    step('draft and self-update', 'T-3 (Draft) never claimed; two polls over the queue\'s own row writes gave no event');
  });

  it('callback and Project Graph: the plan hands over and execution starts with the technical context', async () => {
    h.service.updateWorkItem({ cardId: 'tracker-t-1', patch: { cwd: repo, files: ['src/prices.js'] } }, {});
    await h.finish('tracker-t-1', 'Plan: show monthly prices from src/prices.js.\nNEXT_STAGE: execute');
    // The released session admits the waiting card of the same project.
    await h.service.drainWorkflowQueue(h.board.id, {});
    assert.equal(h.runOf('tracker-t-2')?.routing.stage, 'orchestrate', 'T-2 starts once the session is free');
    await h.finish('tracker-t-2', 'Plan: align the footer.\nNEXT_STAGE: execute');
    // The accepted plan is already queued for execution: the drain started it, nobody forces a stage.
    let run = h.runOf('tracker-t-1');
    assert.equal(run.routing.stage, 'execute');
    assert.equal(run.technicalContext?.phase, 'orient');
    assert.ok(run.technicalContext.commands.some(command => command.startsWith('skeleton')));
    assert.match(h.pool.calls.at(-1).prompt, /Technical context \(Project Graph, model-free\)/);
    assert.deepEqual([h.pool.calls.at(-1).route.projectId, h.pool.calls.at(-1).route.stage], ['site', 'execute']);
    step('callback, Project Graph', `plan accepted, execute run ${run.id} with orient at ${run.technicalContext.revision} (${run.technicalContext.commands.join('; ')})`);
  });

  it('edit in flight and duplicate delivery: one revision, the running stage kept until the orchestrator stops it, a redelivery ignored', async () => {
    let execute = h.runOf('tracker-t-1');
    h.editRow('T-1', { description: 'Monthly and yearly prices.', acceptance: 'Monthly and yearly prices are shown' });
    let applied = await h.settle();
    assert.deepEqual(applied.events.map(event => `${event.kind}@${event.revision}`), ['requirement_change@2']);
    assert.equal(h.sg.get(`workflowRuns/${execute.id}`).status, 'running', 'the board keeps the running stage');
    assert.deepEqual(execute.taskIds.filter(taskId => stops.includes(taskId)), [], 'the board stops no task');
    await h.finish('tracker-t-1', 'Wrote one page.');
    assert.equal(h.sg.get(`workflowRuns/${execute.id}`).status, 'completed');
    assert.equal(open('tracker-t-1').columnId, 'in-progress', 'the stale result is held and the card stays put for the orchestrator');
    assert.ok(open('tracker-t-1').metadata.orchestratorTurn, 'an orchestrator turn is due');
    h.service.updateWorkflowBoard({ patch: { automation: { recovery: 'auto', returnWake: 'auto' } }, actor: 'test', reason: 'The orchestrator is woken by returns.' });
    await h.service.reconcileWorkflowEscalations({ boardId: h.board.id });
    let card = open('tracker-t-1');
    let event = {
      kind: 'requirement_change',
      key: `T-1:input:2:${card.metadata.tracker.fingerprint}`,
      revision: 2,
      fingerprint: card.metadata.tracker.fingerprint,
      changed: ['acceptance', 'description'],
    };
    await h.dispatcher.applyEvent('tracker-t-1', { taskId: 'T-1', rowKey: '1', title: card.title, status: 'In progress', fields: h.row('T-1') }, event);
    assert.equal(h.records('input_revision', 'tracker-t-1').length, 1, 'the redelivered event is applied once');
    assert.equal((await h.poll()).events.length, 0);
    step('edit in flight, duplicate delivery', `revision 2 acknowledged ("${h.row('T-1').notification}"), execute ${execute.id} kept running, the board stopped no task, its stale result is held for the orchestrator, redelivery applied 0 times`);
  });

  it('pause and resume through the tracker status', async () => {
    h.editRow('T-2', { status: 'Draft' });
    assert.deepEqual((await h.poll()).events.map(item => item.kind), ['pause']);
    assert.ok(open('tracker-t-2').blockers.includes('Paused in the tracker.'));
    h.editRow('T-2', { status: 'In progress' });
    assert.deepEqual((await h.poll()).events.map(item => item.kind), ['resume']);
    assert.equal(open('tracker-t-2').blockers.includes('Paused in the tracker.'), false);
    assert.deepEqual(Object.values(h.sg.get('workflowRuns')).filter(run => run.cardId === 'tracker-t-2' && ['paused', 'recovering'].includes(run.status)), [], 'the paused stage continues; no taskless run holds the card');
    step('pause and resume', 'T-2 paused by the Draft status and resumed by In progress, each once');
  });

  it('restart: the state reloads, checkpoints restore and nothing runs twice', async () => {
    let calls = h.pool.calls.length;
    let journal = journalIds().length;
    runsBeforeRestart = new Set(Object.keys(h.sg.get('workflowRuns')));
    await h.close();
    h = wirePool(createTrackerHarness({ rows: ROWS, dir: h.dir }));
    let restored = h.service.orchestration.restore();
    assert.ok(restored.every(item => item.replayed === 0), 'every checkpoint was current');
    assert.equal(h.pool.calls.length, 0, 'the new process started no run');
    assert.equal(journalIds().length, journal);
    await h.poll();
    assert.equal(h.pool.calls.length, 0, 'a poll after the restart starts nothing');
    step('restart', `state reloaded, ${restored.length} checkpoints restored with 0 replays, 0 runs started (before: ${calls} runs)`);
  });

  it('context refresh: the replanning turn starts from the checkpoint with the current revision', async () => {
    let replan = h.runOf('tracker-t-1');
    assert.equal(replan.inputRevision, 2);
    let site = h.service.orchestration.checkpoints.get(projectOrchestratorKey({ projectId: 'site' }));
    let block = checkpointPromptBlock(site, { allowanceTokens: 10_000, card: id => h.sg.get(`workflowCards/${id}`) });
    assert.match(block.text, /tracker-t-1 \[project site\] \(task T-1, revision 2\)/);
    assert.ok(replan.preparation, 'the run context was prepared again for this run');
    step('context refresh', `replan turn ${replan.id} at input revision 2; preparation ${replan.preparation.contextRevision ?? '-'} (triggers ${replan.preparation.triggers.join(', ') || '-'})`);
  });

  it('quota wait: Agent Pool\'s quota answer holds the card without a failed run or a model call', async () => {
    fs.mkdirSync(path.dirname(availabilityFile()), { recursive: true });
    fs.writeFileSync(availabilityFile(), JSON.stringify({
      claude: {
        apiKeySource: 'none',
        rateLimit: {
          status: 'rejected',
          resetsAt: Math.floor(h.clock.value / 1000) + 3600,
          rateLimitType: 'five_hour',
          isUsingOverage: false,
          overageStatus: null,
          utilization: 1,
        },
        observedAt: Date.now(),
      },
    }));
    quotaWindow.rejected = true;
    await h.finish('tracker-t-1', 'Monthly and yearly prices in src/prices.js.\nNEXT_STAGE: execute');
    let calls = h.pool.calls.length;
    await h.service.drainWorkflowQueue(h.board.id, {});
    let waiting = h.service.cardWaiting('tracker-t-1');
    assert.equal(waiting?.waitClass, 'quota');
    assert.equal(h.pool.calls.length, calls, 'no run started while the window is used up');
    assert.equal(Object.values(h.sg.get('workflowRuns')).filter(run => run.cardId === 'tracker-t-1' && run.status === 'failed').length, 0);
    assert.match((await h.service.getBoardProjectionWithRuntime({})).quota.status, /rejected/);
    // The window resets: the queue admits the card without anyone asking a model.
    quotaWindow.rejected = false;
    fs.rmSync(availabilityFile(), { force: true });
    h.clock.value = (Math.floor(h.clock.value / 1000) + 3601) * 1000;
    await h.service.drainWorkflowQueue(h.board.id, {});
    assert.equal(h.runOf('tracker-t-1').routing.stage, 'execute');
    assert.equal(h.pool.calls.length, calls + 1);
    step('quota wait', `${waiting.reason}/${waiting.cause} (class ${waiting.waitClass}) until the reset, then admitted by the queue; 0 runs while waiting`);
  });

  it('denied tool, model and provider routes', async () => {
    let audit = claudeRunGuard({ stage: 'audit' });
    assert.equal(audit.readOnly, true);
    assert.match(decideToolUse({ tool_name: 'Edit', tool_input: { file_path: 'src/prices.js' } }, audit), /read-only/);
    assert.equal(decideToolUse({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, audit), null, 'the shell stays for tests');
    let forbidden = await h.service.ownerControls.preview({ cardId: 'tracker-t-2', action: 'override_model', params: { provider: 'claude', model: 'claude-opus-5-5' } }, {});
    assert.deepEqual([forbidden.available, forbidden.reason], [false, 'model_refused']);
    // The ops project runs on a provider this installation cannot route: its row is taken, nothing starts.
    let calls = h.pool.calls.length;
    h.editRow('T-4', { status: 'Ready' });
    assert.deepEqual((await h.poll()).claimed.map(item => item.taskId), ['T-4']);
    assert.equal(h.pool.calls.length, calls, 'a refused provider route starts nothing');
    let refusal = h.runOf('tracker-t-4')?.routing ?? open('tracker-t-4').routing;
    assert.equal(refusal?.refused, true);
    await h.poll();
    assert.equal(open('tracker-t-4').columnId, 'ready');
    assert.equal(h.service.cardWaiting('tracker-t-4').reason, 'guard');
    assert.equal(h.row('T-4').status, 'In progress', 'a denied route is not a human question');
    step('denied routes', `Edit refused in the read-only audit (shell allowed); premium override refused (${forbidden.reason}); project ops on codex refused (${refusal.reason}), T-4 row "${h.row('T-4').status}"`);
  });

  it('cancellation and reassignment', async () => {
    h.editRow('T-2', { status: 'Cancelled' });
    let cancelled = await h.poll();
    assert.deepEqual(cancelled.events.map(item => item.kind), ['cancellation']);
    assert.equal(open('tracker-t-2').columnId, 'rejected');
    let claim = h.row('T-1').claim;
    h.editRow('T-1', { assignee: 'w2' });
    assert.deepEqual((await h.poll()).events.map(item => item.kind), ['reassignment']);
    assert.equal(h.row('T-1').claim, claim, 'the claim stays until the running stage has stopped');
    h.editRow('T-1', { assignee: 'w1' });
    let back = await h.poll();
    assert.deepEqual(back.events.map(item => item.kind), ['handoff_cancelled']);
    assert.equal(h.row('T-1').claim, claim);
    assert.deepEqual([h.runOf('tracker-t-1').routing.stage, h.runOf('tracker-t-1').status], ['execute', 'running'], 'the stage paused by the reassignment continues');
    step('cancellation, reassignment', 'T-2 cancelled (rejected, claim released); T-1 reassigned to w2 (its execute paused) and back before the release, the execute run continuing under the same claim');
  });

  it('execution, read-only acceptance and the result on the originating row', async () => {
    // The execute stage's work: a change in the card's worktree (a completed run with no diff is not proof).
    let checkout = open('tracker-t-1').metadata.worktree?.path ?? repo;
    fs.writeFileSync(path.join(checkout, 'src', 'prices.js'), 'export function monthlyPrice(plan) {\n  return plan.monthly;\n}\n\nexport function yearlyPrice(plan) {\n  return plan.monthly * 12;\n}\n');
    await h.finish('tracker-t-1', 'Monthly and yearly prices are shown.');
    // The card stays in execution: the project orchestrator is woken and moves it to audit itself.
    assert.equal(open('tracker-t-1').columnId, 'in-progress');
    await h.service.reconcileWorkflowEscalations({ boardId: h.board.id });
    let turn = h.runOf('tracker-t-1');
    assert.equal(turn.routing.stage, 'orchestrate');
    await h.service.requestWorkflowTransition({
      cardId: 'tracker-t-1',
      toColumnId: 'quality-audit',
      reason: 'The work is ready for review.',
    }, {
      principal: agentPrincipal({ slug: turn.leaseOwner }),
    });
    await h.finish('tracker-t-1', 'Moved to audit.');
    // The stage driver call for the card's next column action (the harness board has manual pickup).
    await h.service.orchestrateWorkItem({ cardId: 'tracker-t-1' });
    let audit = h.runOf('tracker-t-1');
    assert.equal(audit.routing.stage, 'audit');
    assert.ok(audit.readOnlyCheck?.before, 'the audit checkout is pinned');
    await h.finish('tracker-t-1', 'Both prices are shown.\nCOMPLETION_PROOF: PASS');
    let settled = h.sg.get(`workflowRuns/${audit.id}`);
    assert.deepEqual([settled.status, settled.readOnlyCheck.changed], ['completed', false]);
    let card = open('tracker-t-1');
    let column = h.service.ensureBoard(card.boardId).columns.find(item => item.id === card.columnId);
    if (column?.automation?.action !== 'close') h.moveCard('tracker-t-1', 'done');
    let closed = await h.poll();
    assert.deepEqual(closed.finished, [{ taskId: 'T-1', state: 'done' }]);
    assert.equal(h.row('T-1').status, 'Done');
    assert.match(h.row('T-1').output, /card tracker-t-1 \(Done\).*answer in chat /);
    assert.deepEqual(h.records('delivery', 'tracker-t-1').map(record => record.revision), [2]);
    step('acceptance and delivery', `audit ${audit.id} read-only check unchanged, PASS; row T-1 Done with "${h.row('T-1').output}", delivery for revision 2 only`);
  });

  it('no stale closure, duplicate effect, orphaned work or idle model spend', async () => {
    await h.poll();
    await h.poll();
    assert.deepEqual(h.records('delivery', 'tracker-t-1').map(record => record.revision), [2], 'one delivery, of the current revision');
    let ids = journalIds();
    assert.equal(new Set(ids).size, ids.length);
    let intakes = h.records('intake', 'tracker-t-1').map(record => `${record.kind}@${record.revision}`);
    assert.equal(new Set(intakes.filter(item => item.startsWith('requirement_change'))).size, intakes.filter(item => item.startsWith('requirement_change')).length);
    let running = Object.values(h.sg.get('workflowRuns')).filter(run => ['requested', 'running', 'recovering'].includes(run.status));
    assert.deepEqual(running.map(run => run.cardId), [], 'no run is left running');
    assert.deepEqual(Object.keys(h.sg.get('workflowLeases') ?? {}), [], 'no card lease is left');
    let main = h.service.orchestration.checkpoints.get('main');
    assert.equal(main.commitments.find(item => item.key === 'deliver:T-1').status, 'done');
    assert.deepEqual(main.pendingCallbacks.filter(item => item.cardId === 'tracker-t-1'), []);
    assert.deepEqual(main.pendingCallbacks, [], 'MAIN waits for no callback of a stopped, cancelled or settled run');
    let site = h.service.orchestration.checkpoints.get(projectOrchestratorKey({ projectId: 'site' }));
    assert.deepEqual(site.pendingCallbacks, []);
    // Every model run since the restart is a stage run the board holds; none ran during waits, polls,
    // the restore or a refusal.
    let runsSince = Object.values(h.sg.get('workflowRuns')).filter(run => !runsBeforeRestart.has(run.id) && run.taskIds.length);
    let startedTasks = h.pool.calls.map((_, index) => runsSince.flatMap(run => run.taskIds)[index]);
    assert.equal(h.pool.calls.length, runsSince.length);
    assert.ok(startedTasks.every(Boolean), 'each started task belongs to a board run');
    let stages = runsSince.map(run => `${run.routing?.stage} ${run.status}`);
    step('invariants', `deliveries [2]; ${ids.length} unique journal events; 0 running runs, leases or pending callbacks (MAIN and site); since the restart ${h.pool.calls.length} model runs, each a stage run: ${stages.join(', ')}`);
  });
});
