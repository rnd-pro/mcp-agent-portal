// The capabilities card's draft: each layer edits its own place in `agentPortal.capabilities`, an emptied setting
// inherits again, the pin override is all or nothing, and the card's text exists in every Portal locale.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  addStepLayer,
  applyEntryEdit,
  entryOf,
  layerOptions,
  overrideWith,
  routeTableRows,
} from '../../web/panels/GroupManager/capability-draft.js';
import { CAPABILITY_LOCALE_MESSAGES } from '../../web/common/capability-locales.js';

let t = (key, params = {}) => `${key}${Object.keys(params).length ? JSON.stringify(params) : ''}`;

describe('capability draft', () => {
  it('writes each layer to its own place and drops emptied settings', () => {
    let document = {};
    applyEntryEdit(document, 'global', 'image.generate', 'resource', 'image-cli');
    applyEntryEdit(document, 'project:p1', 'image.generate', 'maxCost', 'free');
    applyEntryEdit(document, 'workflow:avatar', 'image.edit', 'fallback', [
      'mock-image',
    ]);
    applyEntryEdit(document, 'step:avatar/mouth', 'image.edit', 'pin', 'image-cli@gpt-image');
    assert.deepEqual(document, {
      global: {
        'image.generate': {
          resource: 'image-cli',
        },
      },
      projects: {
        p1: {
          'image.generate': {
            maxCost: 'free',
          },
        },
      },
      workflows: {
        avatar: {
          defaults: {
            'image.edit': {
              fallback: [
                'mock-image',
              ],
            },
          },
          steps: {
            mouth: {
              'image.edit': {
                pin: 'image-cli@gpt-image',
              },
            },
          },
        },
      },
    });
    applyEntryEdit(document, 'global', 'image.generate', 'resource', '');
    applyEntryEdit(document, 'workflow:avatar', 'image.edit', 'fallback', []);
    assert.deepEqual(document.global, {});
    assert.deepEqual(document.workflows.avatar.defaults, {});
    assert.deepEqual(entryOf(document, 'step:avatar/mouth', 'image.edit'), {
      pin: 'image-cli@gpt-image',
    });
  });

  it('lists the layers of known projects and of the workflows and steps the draft names', () => {
    let document = {};
    assert.equal(addStepLayer(document, 'avatar/mouth'), 'step:avatar/mouth');
    assert.equal(addStepLayer(document, 'avatar'), null);
    assert.equal(addStepLayer(document, 'a/b/c'), null);
    assert.deepEqual(layerOptions(document, [
      {
        id: 'p1',
        name: 'Shop',
      },
    ], t).map(option => option.value), [
      'global',
      'project:p1',
      'workflow:avatar',
      'step:avatar/mouth',
    ]);
  });

  it('keeps a pin override only with both fields or clears it', () => {
    let next = overrideWith({}, 'approvedBy', ' owner ');
    assert.deepEqual(next, {
      approvedBy: 'owner',
      reason: '',
    });
    assert.equal(overrideWith({
      override: next,
    }, 'approvedBy', ''), null);
  });

  it('shows rejected candidates and the refusal code of a route', () => {
    let [row] = routeTableRows([
      {
        workflowId: 'avatar',
        stepId: 'mouth',
        capability: 'image.edit',
        allowed: false,
        resource: null,
        sources: {
          resource: 'step',
          maxCost: 'installation',
        },
        ceilings: {
          maxCost: 'subscription',
          effects: [
            'read',
            'write',
          ],
        },
        pin: {
          resource: 'image-cli',
          model: 'gpt-image',
          layer: 'step',
        },
        candidates: [
          {
            resource: 'image-cli',
            accepted: false,
            reasons: [
              'unavailable:binary_missing',
            ],
          },
        ],
        notes: [],
        refusal: {
          code: 'pinned_resource_unavailable',
        },
      },
    ], t);
    assert.equal(row.rejected.text, 'image-cli: unavailable:binary_missing');
    assert.equal(row.sources.text, 'resource: step');
    assert.equal(row.check.badge.label, 'pinned_resource_unavailable');
  });

  it('has the same text keys in every locale', () => {
    let english = Object.keys(CAPABILITY_LOCALE_MESSAGES.en).sort();
    for (let locale of ['ru', 'es']) assert.deepEqual(Object.keys(CAPABILITY_LOCALE_MESSAGES[locale]).sort(), english);
  });
});
