import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetLocalization } from 'symbiote-ui/locale';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { ownerInterventions } from '../../src/iso/workflow-card-facts.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { fetchWorkflowCardDetail } from '../../web/services/workflow-board.js';
import { createInspectorFactRows } from '../../web/panels/WorkflowBoard/workflow-card-inspector-facts.js';

// Owner interventions (D6): owner commands that took effect plus open decisions the owner answered. The
// inspector reads them from the card detail the web fetches, so they hold after a reload and a restart.
describe('owner interventions', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-interventions-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetLocalization();
    configurePortalLocalization({
      settings: { localization: { mode: 'en' } },
      document: { documentElement: { dataset: {}, lang: '', dir: '' } },
    });
    harness = createBoardHarness();
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  // The inspector row, from the card detail as the web fetches it (a JSON round trip, as after a reload).
  async function inspectorRow(service, cardId) {
    let fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => JSON.parse(JSON.stringify({ ok: true, ...service.getWorkflowCardDetail({ cardId }) })),
    });
    let card = await fetchWorkflowCardDetail({ cardId }, { fetchImpl });
    return createInspectorFactRows(card, { cards: [] }).find(row => row.key === 'interventions');
  }

  let command = (cardId, action, params) => harness.service.ownerControls.apply({
    cardId,
    action,
    commandId: `${action}-${Math.random()}`,
    expectedVersion: harness.service.getCard(cardId).version,
    params,
    reason: 'owner test',
  }, {});

  it('counts an applied priority change before and after a reload and a restart', async () => {
    harness.readyCard('c1');
    let before = await inspectorRow(harness.service, 'c1');
    assert.match(before.value, /^0: /);
    let applied = await command('c1', 'change_priority', { priority: 'high' });
    assert.equal(applied.status, 'priority_changed');
    let row = await inspectorRow(harness.service, 'c1');
    assert.equal(row.value, '1: 1 owner command(s), 0 answered decision(s)');
    assert.match(row.title, /Comments and refused commands are not counted/);

    await harness.close();
    let restarted = createBoardHarness({ dir: harness.dir, load: true });
    try {
      assert.equal((await inspectorRow(restarted.service, 'c1')).value, '1: 1 owner command(s), 0 answered decision(s)');
    } finally {
      await restarted.close();
    }
  });

  it('counts an answered decision, not a comment, a reply that closes nothing or a refused command', async () => {
    harness.readyCard('c2');
    let { service } = harness;
    service.addCardComment({ cardId: 'c2', body: 'Looks fine.' });
    service.replyToCard({ cardId: 'c2', body: 'An aside.', resolve: false });
    let stale = await harness.service.ownerControls.apply({
      cardId: 'c2',
      action: 'change_priority',
      commandId: 'stale-1',
      expectedVersion: service.getCard('c2').version - 1,
      params: { priority: 'low' },
    }, {});
    assert.equal(stale.status, 'stale');
    assert.match((await inspectorRow(service, 'c2')).value, /^0: /);

    service.replyToCard({ cardId: 'c2', body: 'Use the serif font.', resolve: true });
    assert.equal((await inspectorRow(service, 'c2')).value, '1: 0 owner command(s), 1 answered decision(s)');
  });

  it('skips owner commands that changed nothing', () => {
    let event = (outcome) => ({ sideEffects: [{ type: 'owner_command', action: 'override_model', outcome }] });
    assert.deepEqual(ownerInterventions([
      event('model_overridden'),
      event('refused'),
      event('stale_revision'),
      { sideEffects: [{ type: 'independent_audit', outcome: 'approved' }] },
      { sideEffects: [{ type: 'comment' }, { type: 'return', source: 'human', resolved: true }] },
    ]), { commands: 1, decisions: 1, total: 2 });
  });
});
