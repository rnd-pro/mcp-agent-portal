import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { journalEventId } from '../../src/node/orchestration/orchestration-journal.js';
import { projectOrchestratorKey } from '../../src/node/project-orchestrators.js';

const ROWS = [
  {
    id: 'T-A',
    title: 'Ship the pricing page',
    description: 'Monthly prices.',
    project: 'site',
  },
  {
    id: 'T-B',
    title: 'Document the pricing API',
    description: 'Endpoints and fields.',
    project: 'docs',
  },
];
const KEY = 'T-A->T-B';
const SITE = projectOrchestratorKey({ projectId: 'site' });
const DOCS = projectOrchestratorKey({ projectId: 'docs' });

// A gate can refuse a move. The journal keeps the refused event with its target column, but the card did not move.
describe('orchestration checkpoints: refused transitions', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestration-refused-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, {
      recursive: true,
      force: true,
    });
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  async function linked() {
    harness = createTrackerHarness({ rows: ROWS });
    await harness.poll();
    harness.service.linkDependency({
      cardId: 'tracker-t-a',
      dependsOn: [
        { cardId: 'tracker-t-b' },
      ],
    }, {});
    settle();
  }

  function settle() {
    harness.service.orchestration.consolidatePending();
    harness.service.orchestration.consolidatePending();
  }

  function checkpoint(scope) {
    return harness.service.orchestration.checkpoints.get(scope);
  }

  function linkStates() {
    return [
      checkpoint('main').dependencies.find(item => item.key === KEY).status,
      checkpoint(SITE).dependencies.find(item => item.key === KEY).status,
      checkpoint(DOCS).dependencies.find(item => item.key === 'T-B->T-A').status,
    ];
  }

  function endings() {
    return harness.events(event => /no longer waits|gets no result|is closed/.test(event.reason ?? ''));
  }

  function refuse(toColumnId) {
    let result = harness.service.requestTransition({
      cardId: 'tracker-t-b',
      toColumnId,
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.toColumnId, toColumnId);
    settle();
  }

  it('keeps the chain and its links open when a gate refuses the closing move', async () => {
    await linked();
    let before = checkpoint(DOCS).chains['tracker-t-b'];
    refuse('done');

    let after = checkpoint(DOCS).chains['tracker-t-b'];
    assert.deepEqual([after.status, after.column], [before.status, before.column]);
    assert.equal(checkpoint('main').chains['tracker-t-b'].status, 'open');
    assert.deepEqual(linkStates(), ['open', 'open', 'open']);
    assert.deepEqual(endings(), []);

    harness.moveCard('tracker-t-b', 'done');
    settle();
    assert.deepEqual(linkStates(), ['resolved', 'resolved', 'resolved']);
    assert.equal(endings().length, 2);
  });

  it('does not reopen a closed chain when a gate refuses to move the card back', async () => {
    await linked();
    harness.moveCard('tracker-t-b', 'done');
    settle();
    let card = harness.service.getCard('tracker-t-b');
    append('refused-back', {
      eventType: 'transition',
      card,
      toColumnId: 'ready',
      status: 'blocked',
    });
    settle();
    assert.equal(checkpoint(DOCS).chains['tracker-t-b'].status, 'done');
    assert.equal(checkpoint(DOCS).chains['tracker-t-b'].column, 'done');
  });

  function append(id, { eventType, card, status = 'accepted', toColumnId = null, records = [] }) {
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowTransitions/${id}`,
        value: {
          id,
          eventType,
          boardId: card.boardId,
          cardId: card.id,
          fromColumnId: toColumnId ? card.columnId : null,
          toColumnId,
          actor: 'main',
          mode: 'auto',
          status,
          reason: 'A record of an earlier version.',
          sideEffects: records,
          createdAt: harness.clock.value++,
        },
      },
    ], 'test');
  }

  // The state an earlier version left: both cards were told that the link had ended, and the checkpoints agree.
  function leaveWrongRecords() {
    let link = checkpoint('main').dependencies.find(item => item.key === KEY);
    let record = {
      type: 'dependency',
      from: link.from,
      to: link.to,
      relation: 'depends_on',
      crossProject: true,
      resolved: true,
    };
    append(journalEventId('dependency', `${KEY}:resolved`), {
      eventType: 'dependency',
      card: harness.service.getCard('tracker-t-a'),
      records: [record],
    });
    append(journalEventId('dependency', `${KEY}:counterpart:resolved`), {
      eventType: 'dependency',
      card: harness.service.getCard('tracker-t-b'),
      records: [
        {
          ...record,
          from: link.to,
          to: link.from,
          relation: 'required_by',
          counterpart: true,
        },
      ],
    });
    for (let scope of ['main', SITE, DOCS]) {
      let stored = structuredClone(checkpoint(scope));
      stored.schema = 'orchestration-checkpoint/v2';
      for (let dependency of stored.dependencies) dependency.status = 'resolved';
      harness.sg.commit([
        {
          op: 'set',
          path: `orchestrationCheckpoints/${scope}`,
          value: stored,
        },
      ], 'test');
    }
  }

  async function restart() {
    await harness.close();
    harness = createTrackerHarness({
      rows: ROWS,
      dir: harness.dir,
    });
    settle();
  }

  it('takes a wrong end back at the next start, once, and tells the real end later', async () => {
    await linked();
    refuse('done');
    leaveWrongRecords();
    await restart();
    assert.deepEqual(linkStates(), ['open', 'open', 'open']);
    let corrections = () => harness.events(event => /is open again/.test(event.reason ?? '')).length;
    assert.equal(corrections(), 2);

    await restart();
    assert.equal(corrections(), 2);
    assert.deepEqual(linkStates(), ['open', 'open', 'open']);

    harness.moveCard('tracker-t-b', 'done');
    settle();
    assert.deepEqual(linkStates(), ['resolved', 'resolved', 'resolved']);
    await restart();
    assert.deepEqual(linkStates(), ['resolved', 'resolved', 'resolved']);
    assert.equal(corrections(), 2);
  });

  it('corrects a wrong end into a rejection when the task was rejected meanwhile', async () => {
    await linked();
    leaveWrongRecords();
    harness.moveCard('tracker-t-b', 'rejected');
    await restart();
    assert.deepEqual(linkStates(), ['rejected', 'rejected', 'rejected']);
    let corrections = harness.events().flatMap(event => event.sideEffects ?? []).filter(record => record.reopened);
    assert.deepEqual(corrections.map(record => record.rejected), [true, true], 'one record, as both could share one time');
  });

  it('takes nothing back when the task rests in a closed column', async () => {
    await linked();
    leaveWrongRecords();
    harness.sg.merge('workflowCards/tracker-t-b', { columnId: 'done' });
    await restart();
    assert.deepEqual(harness.events().flatMap(event => event.sideEffects ?? []).filter(record => record.reopened), []);
  });

  it('leaves a real end alone', async () => {
    await linked();
    harness.moveCard('tracker-t-b', 'done');
    settle();
    let journalSize = harness.events().length;
    harness.sg.commit([
      {
        op: 'delete',
        path: 'orchestrationCheckpoints/main',
      },
    ], 'test');
    await restart();
    assert.deepEqual(linkStates(), ['resolved', 'resolved', 'resolved']);
    assert.equal(harness.events().length, journalSize);
  });
});
