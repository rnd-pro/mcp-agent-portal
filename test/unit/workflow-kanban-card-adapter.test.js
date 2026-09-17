import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildKanbanCardPresentation } from '../../web/panels/WorkflowBoard/workflow-kanban-card-adapter.js';

describe('workflow-kanban-card-adapter', () => {
  it('maps the board face into control signals without duplicating column progress', () => {
    let presentation = buildKanbanCardPresentation({
      id: 'c1',
      columnId: 'ready',
      title: 'Task 1',
      realization: { label: 'Realization 3/5', current: 3, total: 5 },
      provider: 'codex',
      model: 'gpt-5.6-sol',
      summary: 'Long inspector-only description',
      ticker: { label: 'Waiting', icon: 'history', kind: '' },
      meta: [{ label: 'High', kind: 'error', title: 'High priority' }],
      footer: [
        { kind: 'dep-blocked', label: '2', icon: 'lock', title: 'Depends on 2' },
        { kind: 'status', label: 'Audit passed', title: 'Signed by reviewer' },
        { kind: 'agent', label: 'Maya', icon: 'smart_toy', accent: '#6A1B9A' },
      ],
      actions: [
        { id: 'transition:in-progress', title: 'Start', icon: 'play_arrow' },
        { id: 'delete', title: 'Delete blocked', icon: 'delete', kind: 'danger', disabled: true },
      ],
    });

    assert.equal(presentation.model.id, 'c1');
    assert.equal(presentation.model.columnId, 'ready');
    assert.equal(presentation.model.description, '');
    assert.equal(presentation.model.currentAction, 'Waiting');
    assert.deepEqual(presentation.model.attention, {
      active: true,
      message: 'High',
      tone: 'danger',
      layout: 'strip',
      icon: 'alertTriangle',
    });
    assert.deepEqual(presentation.model.dependencies, { text: 'Depends on 2' });
    assert.deepEqual(presentation.model.agent, {
      name: 'Maya',
      icon: 'user',
      accent: '#6A1B9A',
      local: false,
      provider: 'codex',
      model: 'gpt-5.6-sol',
    });
    assert.deepEqual(presentation.model.childRealization, {
      label: 'Realization 3/5',
      current: 3,
      total: 5,
      tone: 'blue',
    });
    assert.equal(presentation.model.actions.length, 2);
    assert.equal(presentation.model.actions[1].disabled, true);
    assert.deepEqual(presentation.view.modules, [
      'header',
      'currentAction',
      'dependencies',
      'childRealization',
      'dashboard',
      'agent',
    ]);
    assert.equal(presentation.view.modules.includes('actions'), false);
    assert.equal('stages' in presentation.model, false);
  });

  it('keeps the custom renderer stable and passes normalized faces to it', () => {
    let source = fs.readFileSync(new URL('../../web/panels/WorkflowBoard/WorkflowBoard.js', import.meta.url), 'utf8');
    assert.match(source, /#renderCardBound = \(card\) => this\.#renderCard\(card\)/);
    assert.match(source, /cards: column\.cards\.map\(card => this\.#toKanbanCard\(card, downstream\)\)/);
    assert.match(source, /renderCard: this\.#renderCardBound/);
    assert.match(source, /queueMicrotask\(\(\) => \{/);
    assert.match(source, /if \(!el\.isConnected\) return/);
    assert.match(source, /el\.setCard\(model\)/);
    assert.match(source, /el\.setView\(view\)/);

    let cssSource = fs.readFileSync(
      new URL('../../web/panels/WorkflowBoard/WorkflowBoard.css.js', import.meta.url),
      'utf8',
    );
    assert.match(
      cssSource,
      /--sn-kanban-card-selected-bg:\s*var\(--sn-kanban-card-bg\)/,
    );
  });

  it('reads host-only modules from the normalized board card raw payload', () => {
    let presentation = buildKanbanCardPresentation({
      id: 'c2',
      title: 'Wrapped card',
      footer: [],
      raw: {
        realization: { label: 'Realization 1/2', current: 1, total: 2 },
        provider: 'codex',
        model: 'gpt-5.6-sol',
        agent: { label: 'ui-engineer', icon: 'smart_toy', accent: '#6A1B9A' },
      },
    });

    assert.equal(presentation.model.childRealization.current, 1);
    assert.equal(presentation.model.agent.name, 'ui-engineer');
    assert.equal(presentation.model.agent.provider, 'codex');
    assert.ok(presentation.view.modules.includes('childRealization'));
    assert.ok(presentation.view.modules.includes('agent'));
  });
});
