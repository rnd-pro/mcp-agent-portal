// A tracker task that MAIN or a project orchestrator works on, driven by passes of the board loop.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { scopeRevision } from '../../../src/node/owner-controls/independent-audit.js';
import { handleWorkflowBoardTool } from '../../../src/node/proxy/workflow-board-tools.js';
import { agentPrincipal, humanPrincipal } from '../../../src/node/server/principal.js';
import { createTrackerHarness, useMainCoordinator } from './tracker-main-board.js';

// A pid no live process can hold: Linux pid_max is at most 4194304 and macOS pids stay below 100000, so a recorded
// process with this pid is proven ended and never matches a process started by a later test.
export const ENDED_PID = 2147483647;

export const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
export const HUMAN = {
  principal: humanPrincipal({
    transport: {
      channel: 'loopback',
    },
    label: 'local-human',
  }),
};
export const MAIN = 'tracker-t-1';
export const REPORT = 'Both parts are in place.\nWORKFLOW_RESULT: completed';
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const QUEUE = {
  eligibleStatuses: ['New'],
  donePatch: {
    status: 'Ready for Review',
  },
};

export const LAYOUT = {
  'id': 'T-1',
  'title': 'Layout',
  'status': 'New',
  'Task #': '1',
};
export const THEME = {
  'id': 'T-2',
  'title': 'Theme',
  'status': 'New',
  'Task #': '2',
};

export let harnesses = [];

export async function closeTasks() {
  for (let harness of harnesses.splice(0)) {
    await harness.close();
    harness.remove();
  }
}

export function open(options = {}) {
  let harness = createTrackerHarness({
    rows: [LAYOUT],
    autoStatuses: ['new'],
    stageField: 'stage',
    queueOptions: QUEUE,
    ...options,
  });
  harnesses.push(harness);
  useMainCoordinator(harness, 'shop');
  if (options.projectBoard) {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { coordinator: null } } });
  }
  harness.service.updateWorkflowBoard({
    patch: {
      mode: options.mode ?? 'autonomous',
      ...(options.projectBoard && !options.dir ? { automation: { publishMode: 'after_audit' } } : {}),
    },
    actor: 'test',
    reason: 'test',
  });
  let turns = (cardId = MAIN) => harness.service.getRunsForCard(cardId);
  return {
    ...harness,
    turns,
    card: (id = MAIN) => harness.service.getCard(id),
    // One pass of the board loop, repeated until nothing new starts.
    async tick() {
      for (let pass = 0; pass < 3; pass++) {
        let runtimeTasks = new Map(Object.values(harness.sg.get('workflowRuns') ?? {})
          .filter(run => run.status === 'running')
          .flatMap(run => run.taskIds.map(id => [id, {
            id,
            status: 'running',
            pid: ENDED_PID,
            events: [],
          }])));
        await harness.service.reconcileWorkflowRuntimeTasks({
          boardId: harness.board.id,
        }, runtimeTasks, {
          drive: true,
        });
        await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
        await harness.service.drainWorkflowQueue(harness.board.id, {});
      }
    },
    async split(ids, owner = MAIN) {
      await harness.service.decomposeWorkItem({
        cardId: owner,
        childColumnId: 'backlog',
        childItems: ids.map(id => ({
          id,
          title: `Part ${id}`,
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        })),
      }, AGENT);
    },
    // A child whose audit passed and whose card closed, unless the options say otherwise.
    closeChild(id, { column = 'done', audit = 'passed' } = {}) {
      let card = harness.service.getCard(id);
      let at = harness.clock.value++;
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            columnId: column,
            lifecycle: 'idle',
            metadata: {
              ...card.metadata,
              enteredColumn: column,
              enteredColumnAt: at,
            },
            version: card.version + 1,
          },
        },
        ...(audit ? [
          {
            op: 'set',
            path: `workflowChecks/${id}`,
            value: {
              cardId: id,
              checks: {
                audit: {
                  status: audit,
                },
              },
            },
          },
        ] : []),
      ], 'test');
    },
    patchCard(id, metadata, extra = {}) {
      let card = harness.service.getCard(id);
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            ...extra,
            metadata: {
              ...card.metadata,
              ...metadata,
            },
            version: card.version + 1,
          },
        },
      ], 'test');
    },
  };
}

export async function failedAttempt(item, error = 'no rollout for original', signal = true, drive = true) {
  let run = item.runOf(MAIN);
  let sessionId = 'original-session';
  let tasks = new Map(run.taskIds.map(id => [id, {
    id, sessionId, status: 'error', error, completedAt: item.clock.value, events: [],
    ...(signal ? { resumeFailure: { provider: run.routing?.provider ?? 'codex', sessionId, evidence: 'missing_reported' } } : {}),
  }]));
  await item.service.reconcileWorkflowRuntimeTasks({ boardId: item.board.id }, tasks, { drive });
  return tasks;
}

export function decide(run, action = 'new_session') {
  return 'RECOVERY_DECISION: ' + JSON.stringify({
    runId: run.id, action, cause: 'Transcript was removed', evidence: 'Checked original transcript and change abc123',
    completed: 'Installer already built', brief: 'Verify the existing build without repeating setup.',
  });
}

export async function recoveringProject() {
  let h = open({ rows: [{ ...LAYOUT, project: 'shop' }], projectBoard: true });
  await h.poll();
  await h.tick();
  return h;
}

// The end of the running turn of MAIN's card, as Agent Pool reports it.
export async function endTurn(h, end) {
  let run = h.runOf(MAIN);
  let [id] = run.taskIds;
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, new Map([[id, {
    id, status: 'error', completedAt: h.clock.value, events: [], ...end,
  }]]), { drive: true });
  return run;
}

export async function projectSplit(prepare = async () => {}, options = {}) {
  let h = open({ rows: [{ ...LAYOUT, project: 'shop' }], projectBoard: true, ...options });
  let cwd = path.join(h.dir, 'shop');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base'], { cwd });
  await h.poll();
  await h.tick();
  assert.equal(h.card().projectId, 'shop');
  await prepare(h);
  let ids = ['provision', 'routing', 'acceptance'];
  return { h, result: await splitIntoSteps(h, MAIN, ids), ids };
}

// The running orchestrator of a card splits it into parts that wait for one another.
export async function splitIntoSteps(h, cardId, ids) {
  let run = h.runOf(cardId);
  let response = await handleWorkflowBoardTool(
    { ...h.pool.proxy, workflowBoardService: h.service },
    'workflow_board',
    {
      action: 'decompose',
      cardId,
      childItems: ids.map((id, index) => ({
        id,
        title: 'Step ' + id,
        body: 'Work on ' + id,
        owner: ['tooling-engineer', 'backend-engineer', 'qa-engineer'][index],
        acceptanceCriteria: ['Verified'],
        dependsOn: index ? [ids[index - 1]] : [],
      })),
    },
    'mcp',
    { context: { verifiedSlug: run.roleRouting.agent, verifiedTaskId: run.taskIds[0] } },
  );
  let result = JSON.parse(response.content[0].text).result;
  assert.ok(result?.ok, response.content[0].text.slice(0, 400));
  return result;
}

// The task is claimed, split into child cards, and MAIN waits for them.
export async function started(ids = ['a', 'b'], options = {}, prepare = () => {}) {
  let harness = open(options);
  await harness.poll();
  await harness.split(ids);
  prepare(harness);
  await harness.finish(MAIN, `WAIT_FOR: ${ids.join(', ')} | the parts\nWORKFLOW_RESULT: completed`);
  await harness.tick();
  return harness;
}

// A closed child with the reviewed commit decision the board records.
export function reviewedResult(h, id, commits) {
  h.closeChild(id);
  let artifactRevision = 'reviewed';
  let proof = {
    runId: 'review-' + id,
    artifactRevision,
    scopeRevision: scopeRevision(h.card(id)),
    at: h.clock.value++,
  };
  h.sg.set('workflowChecks/' + id, {
    cardId: id,
    checks: {
      audit: {
        ...proof,
        status: 'passed',
        source: 'review_run',
        signedBy: 'code-reviewer',
      },
    },
  });
  h.patchCard(id, {
    commitDecision: {
      ...proof,
      decision: commits.length ? 'committed' : 'no_commit',
      reason: 'Accepted the verified result.',
      commits,
    },
    releasedArtifactRevision: artifactRevision,
    publication: { commits: commits.map(sha => ({ sha })) },
    ...(commits.length ? { commitApproval: { artifactRevision, committedSha: commits.at(-1) } } : {}),
  });
}
