// Reasoning effort as a first-class value: the requested effort on the run route (with its source), the
// effective effort a runner reported (null where it cannot report), and their presentation.
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resetLocalization } from 'symbiote-ui/locale';

import { normalizeWorkflowRouting, normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { latestCardRouting, runReasoningEffort } from '../../src/iso/workflow-board-overview.js';
import { runtimeEffortCheck } from '../../src/node/workflow-run-controls.js';
import { previewPolicy } from '../../src/node/resource-policy/policy-editor.js';
import { PORTAL_LOCALE_MESSAGES } from '../../web/common/portal-locales.js';
import { RESOURCE_SETTINGS_LOCALE_MESSAGES } from '../../web/common/resource-settings-locales.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { effortParts } from '../../web/common/effort-text.js';
import { modelChip, routingText } from '../../web/panels/WorkflowBoard/workflow-card-overview.js';
import { buildAgentProcessGraphModel } from '../../web/services/agent-process-graph.js';
import { describeChatEvents } from '../../web/panels/AgentChat/chat-event-view.js';
import { stageSimulation } from '../../web/panels/GroupManager/routing-simulation.js';

const ROUTE = {
  provider: 'codex',
  model: 'model-a',
  tier: 'standard',
  stage: 'execute',
  reasoningEffort: 'high',
  reasoningEffortSource: 'profile',
};

describe('reasoning effort on the run route', () => {
  beforeEach(() => {
    resetLocalization();
    configurePortalLocalization({
      settings: { localization: { mode: 'en' } },
      document: { documentElement: { dataset: {}, lang: '', dir: '' } },
    });
  });

  it('keeps the requested effort and its source on the run routing', () => {
    let routing = normalizeWorkflowRouting(ROUTE);
    assert.equal(routing.reasoningEffort, 'high');
    assert.equal(routing.reasoningEffortSource, 'profile');
  });

  it('reads the requested effort from the route and the effective one only from the runner report', () => {
    let notReported = { id: 'run-1', routing: ROUTE, effortCheck: null };
    assert.deepEqual(runReasoningEffort(notReported), { requested: 'high', effective: null, source: 'profile', mismatch: false });
    let reported = { id: 'run-1', routing: ROUTE, effortCheck: { requested: 'high', effective: 'medium' } };
    assert.deepEqual(runReasoningEffort(reported), { requested: 'high', effective: 'medium', source: 'profile', mismatch: true });
    // A lowered Claude effort keeps what the group asked for.
    let lowered = { routing: { ...ROUTE, reasoningEffort: 'medium', requestedReasoningEffort: 'xhigh' } };
    assert.equal(runReasoningEffort(lowered).requested, 'xhigh');
  });

  it('normalizes a run effort check without copying the requested value into the effective one', () => {
    let run = normalizeWorkflowRunInput({ id: 'run-1', cardId: 'card-1', effortCheck: { requested: 'high', effective: null } }, { id: 'run-1', now: 1 });
    assert.deepEqual(run.effortCheck, { requested: 'high', effective: null, mismatch: false });
    assert.equal(normalizeWorkflowRunInput({ id: 'run-2', cardId: 'card-1', effortCheck: {} }, { id: 'run-2', now: 1 }).effortCheck, null);
  });

  it('reads the effort check of the run tasks', () => {
    let tasks = new Map([
      ['t1', { effortCheck: { requested: 'high', effective: 'low' } }],
      ['t2', {}],
    ]);
    assert.deepEqual(runtimeEffortCheck({ taskIds: ['t1', 't2'] }, tasks), { requested: 'high', effective: 'low' });
    assert.equal(runtimeEffortCheck({ taskIds: ['t2'] }, tasks), null);
  });

  it('shows the requested and the effective effort apart on the card route', () => {
    let runs = [{ id: 'run-1', routing: ROUTE, effortCheck: { requested: 'high', effective: 'low' }, startedAt: 1 }];
    let routing = latestCardRouting(runs);
    assert.deepEqual(routing.effort, { requested: 'high', effective: 'low', source: 'profile', mismatch: true });
    assert.deepEqual(effortParts(routing.effort), [
      'effort high (requested)',
      'effort from profile',
      'effective effort low',
      'effort differs from the request',
    ]);
    assert.match(routingText(routing), /effort high \(requested\).*effective effort low/);
    assert.equal(modelChip({ routing }).label, 'model-a · high → low');
    assert.equal(modelChip({ routing }).kind, 'warning');
  });

  it('says "not reported" instead of repeating the requested effort', () => {
    let routing = latestCardRouting([{ id: 'run-1', routing: ROUTE, startedAt: 1 }]);
    let parts = effortParts(routing.effort);
    assert.equal(modelChip({ routing }).label, 'model-a · effort high (requested)');
    assert.ok(parts.includes('effective effort not reported'));
    assert.ok(!parts.some(part => part.startsWith('effective effort high')));
  });

  it('shows the standing effort of a stage in the policy preview and the simulation', () => {
    let preview = previewPolicy({}, { modelRouting: { reasoningEffort: { default: 'medium', stages: { execute: 'high' } } } });
    let execute = preview.rows.find(row => row.stage === 'execute');
    assert.equal(execute.reasoningEffort, 'high');
    let simulation = stageSimulation({ allowed: true, model: 'm', provider: 'p', reasoningEffort: 'high' }, null, (key, params = {}) => `${key} ${JSON.stringify(params)}`);
    assert.match(simulation.fields[0].text, /simulator.effortCeiling \{"effort":"high"\}/);
  });

  it('shows the effort of the finished turn on the process graph and the chat model line', () => {
    let turn = effort => ({ role: 'thinking', done: true, meta: { model: 'model-a', ...effort } });
    let graph = (chat) => buildAgentProcessGraphModel({ chat: { id: 'c', agent: 'orchestrator', ...chat } }).nodes[0].metadata.description;
    let differs = [turn({ requestedEffort: 'high', effectiveEffort: 'low' })];
    assert.equal(graph({ messages: differs }), 'model-a · effort high (requested) · effective effort low · effort differs from the request');
    assert.equal(graph({ messages: [turn({ requestedEffort: 'high' })] }), 'model-a · effort high (requested) · effective effort not reported');
    let chips = describeChatEvents(differs)[0].meta.chips;
    assert.deepEqual(chips.slice(-2).map(chip => [chip.text, chip.tone ?? null]), [['effort high (requested)', null], ['effort low (effective)', 'warn']]);
  });

  it('has every effort string in all supported languages', () => {
    let keys = ['portal.workflow.route.effort', 'portal.workflow.route.effortEffective', 'portal.workflow.route.effortNotReported',
      'portal.workflow.route.effortDiffers', 'portal.workflow.route.effortSource', 'portal.chatEvent.chip.effortEffective',
      'portal.chatEvent.chip.effortNotReported', 'portal.chatEvent.chip.effortNotReportedTitle', 'portal.chatEvent.chip.effortDiffers'];
    for (let lang of Object.keys(PORTAL_LOCALE_MESSAGES)) {
      for (let key of keys) assert.ok(PORTAL_LOCALE_MESSAGES[lang][key], `${lang} ${key}`);
    }
    for (let lang of Object.keys(RESOURCE_SETTINGS_LOCALE_MESSAGES)) {
      assert.ok(RESOURCE_SETTINGS_LOCALE_MESSAGES[lang]['portal.simulator.effortCeiling'], `${lang} simulator.effortCeiling`);
    }
  });
});
