import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { applyConsultationEdit, consultationEntry, consultationPreviewText, consultationScopes } from '../../web/panels/GroupManager/consultation-draft.js';
import { previewPolicy, validatePolicyDocument } from '../../src/node/resource-policy/policy-editor.js';

const ALL_MODES = [
  'advisory',
  'investigative',
  'review',
];

function edit(modelRouting, layer, key, field, value) {
  applyConsultationEdit(modelRouting, layer, {
    group: 'consultation',
    key,
    field,
    value,
  });
}

describe('consultation settings in the resource editor draft', () => {
  it('writes global and project entries that the policy accepts and the preview resolves', () => {
    let modelRouting = {};
    assert.deepEqual(consultationEntry(modelRouting, 'global', '').inherited, {
      enabled: true,
      mode: 'advisory',
      modes: ALL_MODES,
      resources: [
        'teamMemory',
        'projectFiles',
        'projectGraph',
        'git',
      ],
    });

    edit(modelRouting, 'global', '', 'modes', [
      'advisory',
      'investigative',
    ]);
    edit(modelRouting, 'global', '', 'mode', 'investigative');
    edit(modelRouting, 'global', 'role:auditor', 'resources', ['git']);
    edit(modelRouting, 'project:shop', 'stage:audit', 'resources', [
      'projectFiles',
      'git',
    ]);
    assert.deepEqual(modelRouting, {
      consultations: {
        modes: [
          'advisory',
          'investigative',
        ],
        mode: 'investigative',
        roles: {
          auditor: {
            resources: ['git'],
          },
        },
      },
      projects: {
        shop: {
          consultations: {
            stages: {
              audit: {
                resources: [
                  'projectFiles',
                  'git',
                ],
              },
            },
          },
        },
      },
    });
    assert.deepEqual(validatePolicyDocument({ modelRouting }), []);

    let entry = consultationEntry(modelRouting, 'project:shop', 'stage:audit');
    assert.deepEqual(entry.own.resources, [
      'projectFiles',
      'git',
    ]);
    assert.equal(entry.inherited.mode, 'investigative', 'the entry inherits the global default');
    assert.deepEqual(entry.inherited.modes, [
      'advisory',
      'investigative',
    ]);

    let rows = Object.fromEntries(previewPolicy({ projectId: 'shop' }, { modelRouting }).rows.map(row => [row.stage, row.consultation]));
    assert.deepEqual(rows.audit.resources, [
      'projectFiles',
      'git',
    ]);
    assert.equal(rows.audit.sources.resources, 'stage');
    assert.deepEqual(rows.execute.resources, [
      'teamMemory',
      'projectFiles',
      'projectGraph',
      'git',
    ]);
  });

  it('drops a default mode outside the narrowed modes, turns consultations off and inherits again', () => {
    let modelRouting = {
      consultations: {
        mode: 'review',
      },
    };
    edit(modelRouting, 'global', '', 'modes', ['advisory']);
    assert.deepEqual(modelRouting.consultations, {
      modes: ['advisory'],
    });
    assert.deepEqual(validatePolicyDocument({ modelRouting }), []);

    edit(modelRouting, 'global', '', 'enabled', 'off');
    assert.equal(consultationEntry(modelRouting, 'project:shop', '').inherited.enabled, false);
    assert.equal(previewPolicy({ projectId: 'shop' }, { modelRouting }).rows[0].consultation.refused, 'consultations_disabled');

    edit(modelRouting, 'global', '', 'enabled', '');
    edit(modelRouting, 'global', '', 'modes', null);
    edit(modelRouting, 'project:shop', 'role:auditor', 'modes', ['review']);
    edit(modelRouting, 'project:shop', 'role:auditor', 'modes', null);
    assert.deepEqual(modelRouting, {}, 'an entry left without own values is removed');
  });

  it('offers the layer, every stage and every role, including entries saved for other names', () => {
    let modelRouting = {
      projects: {
        shop: {
          consultations: {
            roles: {
              writer: {
                mode: 'advisory',
              },
            },
          },
        },
      },
    };
    assert.deepEqual(consultationScopes(modelRouting, 'project:shop', ['execute', 'audit'], ['auditor']), [
      '',
      'stage:execute',
      'stage:audit',
      'role:auditor',
      'role:writer',
    ]);
  });

  it('reads a full list as "all" in the preview column and names a narrowed one', () => {
    let t = (key, values) => key === 'policy.consultations.all' ? 'all' : `${values.mode}; ${values.modes}; ${values.resources}`;
    assert.equal(consultationPreviewText({
      mode: 'advisory',
      modes: ALL_MODES,
      resources: [
        'teamMemory',
        'projectFiles',
        'projectGraph',
        'git',
      ],
    }, t), 'advisory; all; all');
    assert.equal(consultationPreviewText({
      mode: 'investigative',
      modes: [
        'investigative',
      ],
      resources: [
        'teamMemory',
      ],
    }, t), 'investigative; investigative; teamMemory');
  });
});
