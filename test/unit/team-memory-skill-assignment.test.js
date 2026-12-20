import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { preparationEvent } from '../../src/node/chat-events/config-events.js';
import { createCloudTeamMemory } from '../../src/node/team-memory/cloud-team-memory.js';
import { prepareRunContext } from '../../src/node/team-memory/run-preparation.js';

function docUrl(id) {
  return `https://docs.google.com/document/d/${id}/edit`;
}

const DOCUMENTS = [
  {
    path: 'agents/orchestrator.md',
    text: '---\nname: orchestrator\nrole: orchestrator\ndescription: Plans and delegates\n---\nYou are the orchestrator.',
  },
  {
    path: 'agents/developer.md',
    text: '---\nname: developer\nrole: executor\ndescription: Implements\n---\nYou are the developer.',
  },
  {
    path: 'agents/linter.md',
    text: '---\nname: linter\nrole: executor\ndescription: Lints\nskills: [lint]\n---\nYou are the linter.',
  },
  {
    path: 'agents/auditor.md',
    text: '---\nname: auditor\nrole: auditor\ndescription: Audits the diff\n---\nYou are the auditor.',
  },
  {
    path: 'contexts/global/core.md',
    text: 'Core: verify before reporting.',
  },
  {
    path: 'workspace/demo/context.md',
    text: 'Demo context: the parser project.',
  },
  {
    path: 'skills/process/release.md',
    text: 'Release body: bump, test, publish.',
  },
  {
    path: 'skills/process/review.md',
    text: 'Review body: read the diff.',
  },
  {
    path: 'skills/code/lint.md',
    text: 'Lint body: single quotes.',
  },
];

const CATALOG_MARKDOWN = [
  '# Metadata catalog',
  'contexts/global/core.md',
  docUrl('doc-contexts-global-core-md'),
  '---',
  'id: core',
  'scope: global',
  'description: Core team rules',
  'related_skills:',
  '- skills/process/release.md',
  '- skills/process/review.md',
  '---',
  'skills/process/release.md',
  docUrl('doc-skills-process-release-md'),
  '---',
  'id: release',
  'scope: provider',
  'description: How a release is cut',
  '---',
  'skills/process/review.md',
  docUrl('doc-skills-process-review-md'),
  '---',
  'id: review',
  'scope: provider',
  'description: Review of a diff',
  'activation:',
  'anyText:',
  '- review the diff',
  'related_skills:',
  '- skills/process/release.md',
  '---',
  'skills/code/lint.md',
  docUrl('doc-skills-code-lint-md'),
  '---',
  'id: lint',
  'scope: provider',
  'description: Lint rules',
  '---',
].join('\n');

function docId(path) {
  return `doc-${path.replace(/[^\w]+/g, '-').replace(/-+$/, '')}`;
}

function memoryFixture() {
  let documents = Object.fromEntries(DOCUMENTS.map(item => [
    docId(item.path),
    item.text,
  ]));
  documents['doc-entry'] = DOCUMENTS.map(item => `[${item.path}](${docUrl(docId(item.path))})`).join('\n');
  documents['doc-catalog'] = CATALOG_MARKDOWN;
  return createCloudTeamMemory({
    entryPoint: docUrl('doc-entry'),
    metadataCatalog: docUrl('doc-catalog'),
    readDocument: async (id) => {
      if (!(id in documents)) throw new Error(`no document ${id}`);
      return documents[id];
    },
    readRevision: async () => '1',
  });
}

function preparationInput(args, memory = memoryFixture()) {
  return {
    args: {
      cwd: '/tmp/skill-assignment-project',
      files: [],
      ...args,
    },
    memory,
    config: {},
  };
}

describe('skill assignment of a run', () => {
  it('assigns stage and activation skills as mandatory, and the orchestrator choices as selected, each with its reason', async () => {
    let execute = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      stage_skills: [
        'release',
      ],
      selected_skills: [
        'review: checks the diff against the acceptance criteria',
      ],
    }));
    assert.equal(execute.refusal, null);
    assert.deepEqual(execute.record.skills.mandatory, [
      'release',
    ]);
    assert.deepEqual(execute.record.skills.selected, [
      'review',
    ]);
    assert.deepEqual(execute.record.skills.reasons, [
      {
        name: 'release',
        source: 'stage',
        reason: 'column automation of stage execute',
      },
      {
        name: 'review',
        source: 'orchestrator',
        reason: 'checks the diff against the acceptance criteria',
      },
    ]);
    assert.equal(execute.record.skills.emptyReason, null);

    let activated = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Please review the diff of the parser',
    }));
    assert.deepEqual(activated.record.skills.mandatory, [
      'review',
    ]);
    assert.deepEqual(activated.record.skills.reasons, [
      {
        name: 'review',
        source: 'activation',
        reason: 'activation rules match the task',
      },
      {
        name: 'release',
        source: 'reference',
        reason: 'referenced by review',
      },
    ]);
  });

  it('injects the mandatory and selected skill bodies into the role context of execute and audit runs', async () => {
    let execute = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      stage_skills: [
        'release',
      ],
      selected_skills: [
        'review: checks the diff',
      ],
    }));
    assert.match(execute.agentPrompt, /You are the developer\./);
    assert.match(execute.agentPrompt, /Release body: bump, test, publish\./);
    assert.match(execute.agentPrompt, /Review body: read the diff\./);
    assert.deepEqual(execute.record.skills.delivered, [
      'release',
      'review',
    ]);

    let audit = await prepareRunContext(preparationInput({
      agent_slug: 'auditor',
      stage: 'audit',
      prompt: 'Audit the parser change',
      selected_skills: [
        'lint: checks the parser style',
      ],
    }));
    assert.equal(audit.refusal, null);
    assert.match(audit.agentPrompt, /You are the auditor\./);
    assert.match(audit.agentPrompt, /Lint body: single quotes\./);
    assert.deepEqual(audit.record.skills.delivered, [
      'lint',
    ]);
  });

  it('refuses a run whose mandatory or selected skill is not in Team Memory, and names it', async () => {
    let missingMandatory = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      stage_skills: [
        'missing-skill',
      ],
    }));
    assert.equal(missingMandatory.refusal.reason, 'mandatory_skill_missing');
    assert.match(missingMandatory.refusal.message, /missing-skill/);
    assert.equal(missingMandatory.runContext, null);
    assert.equal(missingMandatory.teamInstructions, null);
    assert.equal(missingMandatory.record.refusal.reason, 'mandatory_skill_missing');

    let missingSelected = await prepareRunContext(preparationInput({
      agent_slug: 'auditor',
      stage: 'audit',
      prompt: 'Audit the parser change',
      selected_skills: [
        'no-such-skill: named by the orchestrator',
      ],
    }));
    assert.equal(missingSelected.refusal.reason, 'selected_skill_missing');
    assert.match(missingSelected.refusal.message, /no-such-skill/);
  });

  it('records the reason when a run selects no skill', async () => {
    let worker = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
    }));
    assert.deepEqual(worker.record.skills.selected, []);
    assert.match(worker.record.skills.emptyReason, /no skill was selected for developer, stage execute/);

    let orchestrator = await prepareRunContext(preparationInput({
      agent_slug: 'orchestrator',
      stage: 'orchestrate',
      prompt: 'Plan the parser split',
    }));
    assert.match(orchestrator.record.skills.emptyReason, /assigns skills to its delegations/);
  });

  it('shows the orchestrator each optional skill with its id, activation and prerequisites', async () => {
    let orchestrator = await prepareRunContext(preparationInput({
      agent_slug: 'orchestrator',
      stage: 'orchestrate',
      prompt: 'Plan the parser split',
    }));
    assert.deepEqual(orchestrator.record.skills.optional, [
      'release',
      'review',
    ]);
    assert.match(orchestrator.runContext, /- review \(id review, revision 1\): Review of a diff\. Activation: anyText review the diff\. Prerequisites: skills\/process\/release\.md\. https:\/\/docs\.google\.com\/document\/d\/doc-skills-process-review-md\/edit/);
    assert.deepEqual(orchestrator.record.skills.offered, [
      {
        name: 'release',
        revision: '1',
      },
      {
        name: 'review',
        revision: '1',
      },
    ]);
  });

  it('records the chat event with names, reasons and delivery, and no document body', async () => {
    let memory = memoryFixture();
    let prepared = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      stage_skills: [
        'release',
      ],
      selected_skills: [
        'review: checks the diff',
      ],
    }, memory));
    let event = preparationEvent(prepared.record, null, {
      chatId: 'chat-1',
    });
    assert.deepEqual(event.details.deliveredSkills, [
      'release',
      'review',
    ]);
    assert.deepEqual(event.details.skillReasons, [
      'release (stage): column automation of stage execute',
      'review (orchestrator): checks the diff',
    ]);
    assert.equal(event.details.emptySkillReason, null);
    let stored = JSON.stringify(event);
    assert.doesNotMatch(stored, /Release body|Review body|You are the developer/);
  });

  it('keeps the delivered skills, their reasons and the empty reason in the run record', async () => {
    let prepared = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      stage_skills: [
        'release',
      ],
    }));
    let run = normalizeWorkflowRunInput({
      id: 'run-1',
      boardId: 'board-1',
      cardId: 'card-1',
      preparation: {
        ...prepared.record,
        skills: {
          ...prepared.record.skills,
          delivered: prepared.record.skills.delivered,
        },
      },
    });
    assert.deepEqual(run.preparation.skills.delivered, [
      'release',
    ]);
    assert.deepEqual(run.preparation.skills.reasons, prepared.record.skills.reasons);
    assert.match(run.preparation.skills.emptyReason, /covered by its mandatory skills/);
  });

  it('records the skills a role receives from its own agent definition', async () => {
    let linter = await prepareRunContext(preparationInput({
      agent_slug: 'linter',
      stage: 'execute',
      prompt: 'Lint the parser',
    }));
    assert.match(linter.agentPrompt, /Lint body: single quotes\./);
    assert.deepEqual(linter.record.skills.delivered, [
      'lint',
    ]);
    assert.deepEqual(linter.record.skills.reasons, [
      {
        name: 'lint',
        source: 'agent-definition',
        reason: 'listed in the agent definition of linter',
      },
    ]);
  });

  it('injects the referenced documents of a selected skill, and links those over the body budget', async () => {
    let execute = await prepareRunContext({
      ...preparationInput({
        agent_slug: 'developer',
        stage: 'execute',
        prompt: 'Ship the parser',
        selected_skills: [
          'review: checks the diff',
        ],
      }),
      config: {
        maxSkillChars: 30,
      },
    });
    assert.match(execute.agentPrompt, /Review body: read the diff\./);
    assert.deepEqual(execute.record.contexts.linked, [
      'skills/process/release.md',
    ], 'the reference of review is over the budget, so it is linked; the selected body is outside the budget');
    assert.deepEqual(execute.record.contexts.loaded, []);
  });

  it('keeps the mandatory project context in the run when the skill bodies are large', async () => {
    let execute = await prepareRunContext({
      ...preparationInput({
        agent_slug: 'developer',
        stage: 'execute',
        prompt: 'Ship the parser',
        selected_skills: [
          'review: checks the diff',
        ],
      }),
      project: {
        id: 'demo',
        name: 'demo',
      },
      config: {
        maxBodyChars: 40,
      },
    });
    assert.ok(execute.record.contexts.loaded.includes('workspace/demo/context.md'), 'project context has its own budget');
    assert.ok(!execute.record.contexts.linked.includes('workspace/demo/context.md'));
    assert.match(execute.runContext, /Demo context: the parser project\./);
    assert.match(execute.agentPrompt, /Review body: read the diff\./);
  });

  it('delivers a selected skill as a body even when it is larger than the whole budget, and links its reference', async () => {
    let execute = await prepareRunContext({
      ...preparationInput({
        agent_slug: 'developer',
        stage: 'execute',
        prompt: 'Ship the parser',
        selected_skills: [
          'review: checks the diff',
        ],
      }),
      config: {
        maxSkillChars: 10,
      },
    });
    assert.equal(execute.refusal, null);
    assert.match(execute.agentPrompt, /Review body: read the diff\./);
    assert.deepEqual(execute.record.skills.delivered, [
      'review',
    ]);
    assert.deepEqual(execute.record.skills.linked, [
      'release',
    ], 'the reference release is over the remaining budget, so it is linked');
  });

  it('delivers a selected skill as a body without a role, even when it is larger than the whole budget', async () => {
    let execute = await prepareRunContext({
      ...preparationInput({
        stage: 'execute',
        prompt: 'Ship the parser',
        selected_skills: [
          'review: checks the diff',
        ],
      }),
      config: {
        maxSkillChars: 10,
      },
    });
    assert.equal(execute.refusal, null);
    assert.match(execute.teamInstructions, /Review body: read the diff\./);
    assert.deepEqual(execute.record.skills.delivered, [
      'review',
    ]);
    assert.deepEqual(execute.record.skills.linked, [
      'release',
    ]);
  });

  it('gives the orchestrator the catalog with revisions, and records the choices it offered', async () => {
    let orchestrator = await prepareRunContext(preparationInput({
      agent_slug: 'orchestrator',
      stage: 'orchestrate',
      prompt: 'Plan the parser split',
    }));
    assert.deepEqual(orchestrator.record.skills.offered, [
      {
        name: 'release',
        revision: '1',
      },
      {
        name: 'review',
        revision: '1',
      },
    ]);
    assert.match(orchestrator.runContext, /- release \(id release, revision 1\)/);
  });

  it('delivers a role default skill once when a selected skill refers to it', async () => {
    let documents = {
      'doc-entry': [
        'agents/developer.md',
        'skills/process/release.md',
        'skills/process/review.md',
      ].map(path => `[${path}](${docUrl(`doc-${path.replace(/[^\w]+/g, '-')}`)})`).join('\n'),
      'doc-catalog': [
        'skills/process/release.md',
        docUrl('doc-skills-process-release-md'),
        '---',
        'id: release',
        'scope: provider',
        'description: How a release is cut',
        '---',
        'skills/process/review.md',
        docUrl('doc-skills-process-review-md'),
        '---',
        'id: review',
        'scope: provider',
        'description: Review of a diff',
        'related_skills:',
        '- skills/process/release.md',
        '---',
      ].join('\n'),
      'doc-agents-developer-md': '---\nname: developer\nrole: executor\ndescription: Implements\nskills: [release]\n---\nYou are the developer.',
      'doc-skills-process-release-md': 'Release body: bump, test, publish.',
      'doc-skills-process-review-md': 'Review body: read the diff.',
    };
    let memory = createCloudTeamMemory({
      entryPoint: docUrl('doc-entry'),
      metadataCatalog: docUrl('doc-catalog'),
      readDocument: async (id) => {
        if (!(id in documents)) throw new Error(`no document ${id}`);
        return documents[id];
      },
      readRevision: async () => '1',
    });
    let execute = await prepareRunContext(preparationInput({
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      selected_skills: [
        'review: checks the diff',
      ],
    }, memory));
    let count = text => text.split('Release body: bump, test, publish.').length - 1;
    assert.equal(execute.refusal, null);
    assert.equal(count(execute.agentPrompt), 1, 'the role default is injected in the agent prompt');
    assert.equal(count(execute.runContext), 0, 'the selected skill refers to the same body, which the run already has');
    assert.equal(execute.record.skills.delivered.filter(name => name === 'release').length, 1);
  });
});
