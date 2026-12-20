import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { prepareDelegationContext } from '../../src/node/team-memory/delegation-context.js';
import { prepareRunContext } from '../../src/node/team-memory/run-preparation.js';

const roots = [];

function localTeamMemory(files) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-local-'));
  roots.push(root);
  for (let [sourcePath, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, sourcePath)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(root, sourcePath), text);
  }
  return root;
}

function localInput(args, extra = {}) {
  return {
    args: {
      cwd: '/tmp/skill-local-project',
      files: [],
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      ...args,
    },
    memory: null,
    config: {},
    ...extra,
  };
}

after(() => {
  for (let root of roots) fs.rmSync(root, {
    recursive: true,
    force: true,
  });
});

describe('skill delivery from a local skills directory', () => {
  it('injects the bodies of stage and selected skills read from the local skills root, and records each as delivered', async () => {
    let root = localTeamMemory({
      'skills/process/release.md': 'Release body: bump, test, publish.',
      'skills/process/review.md': 'Review body: read the diff.',
    });
    let execute = await prepareRunContext(localInput({
      stage_skills: [
        'release',
      ],
      selected_skills: [
        'review: checks the diff',
      ],
    }, { teamMemoryRoot: root }));
    assert.equal(execute.refusal, null);
    assert.equal(execute.record.source, 'local');
    assert.equal(execute.record.skills.resolvedBy, 'local');
    assert.match(execute.teamInstructions, /Release body: bump, test, publish\./);
    assert.match(execute.teamInstructions, /Review body: read the diff\./);
    assert.deepEqual(execute.record.skills.delivered, [
      'release',
      'review',
    ]);
    assert.deepEqual(execute.record.skills.reasons.map(item => item.source), [
      'stage',
      'orchestrator',
    ]);
  });

  it('delivers a local stage or selected skill as a body even over the budget, and links the references the budget does not take', async () => {
    let root = localTeamMemory({
      'skills/process/release.md': 'Release body that is larger than the whole budget.',
      'skills/process/review.md': '---\nname: review\nrelated_contexts: [contexts/global/core.md]\n---\nReview body: read the diff.',
      'contexts/global/core.md': 'Core: verify before reporting.',
    });
    let execute = await prepareRunContext(localInput({
      stage_skills: [
        'release',
      ],
      selected_skills: [
        'review: checks the diff',
      ],
    }, {
      teamMemoryRoot: root,
      config: {
        maxSkillChars: 10,
      },
    }));
    assert.equal(execute.refusal, null);
    assert.deepEqual(execute.record.skills.delivered, [
      'release',
      'review',
    ]);
    assert.deepEqual(execute.record.skills.linked, []);
    assert.match(execute.teamInstructions, /Release body that is larger than the whole budget\./);
    assert.deepEqual(execute.record.contexts.linked, [
      'contexts/global/core.md',
    ], 'a reference is budgeted and is linked once the budget is used up');
    assert.doesNotMatch(execute.runContext, /Core: verify before reporting\./);
  });

  it('refuses a local run whose mandatory skill is missing from the local skills root, and names it', async () => {
    let root = localTeamMemory({
      'skills/process/release.md': 'Release body: bump, test, publish.',
    });
    let execute = await prepareRunContext(localInput({
      stage_skills: [
        'missing-skill',
      ],
    }, { teamMemoryRoot: root }));
    assert.equal(execute.refusal.reason, 'mandatory_skill_missing');
    assert.match(execute.refusal.message, /missing-skill/);
  });

  it('passes stage skills to Agent Pool unchanged when no skill source is configured', async () => {
    let execute = await prepareRunContext(localInput({
      stage_skills: [
        'release',
      ],
    }));
    assert.equal(execute.refusal, null);
    assert.equal(execute.record.skills.resolvedBy, 'agent-pool');
    assert.deepEqual(execute.record.skills.delivered, [
      'release',
    ]);
  });

  it('injects the documents a local skill refers to, and records them as loaded references', async () => {
    let root = localTeamMemory({
      'skills/process/release.md': 'Release body: bump, test, publish.',
      'skills/process/review.md': '---\nname: review\nrelated_skills: [skills/process/release.md]\nrelated_contexts: [contexts/global/core.md]\n---\nReview body: read the diff.',
      'contexts/global/core.md': 'Core: verify before reporting.',
    });
    let execute = await prepareRunContext(localInput({
      selected_skills: [
        'review: checks the diff',
      ],
    }, { teamMemoryRoot: root }));
    assert.match(execute.runContext, /Core: verify before reporting\./);
    assert.match(execute.runContext, /Release body: bump, test, publish\./);
    assert.deepEqual(execute.record.contexts.loaded, [
      'skills/process/release.md',
      'contexts/global/core.md',
    ]);
    assert.deepEqual(execute.record.skills.reasons.map(item => `${item.name}:${item.source}`), [
      'review:orchestrator',
      'release:reference',
    ]);
  });

  it('gives a local orchestrator the catalog of the skills it does not hold, with revisions, and records the offer', async () => {
    let root = localTeamMemory({
      'skills/process/release.md': '---\nname: release\nid: skill-release\ndescription: How a release is cut\nactivation:\n  anyText: [publish]\n---\nRelease body.',
      'skills/process/review.md': 'Review body: read the diff.',
    });
    let orchestrate = await prepareRunContext(localInput({
      agent_slug: 'orchestrator',
      stage: 'orchestrate',
      stage_skills: [
        'review',
      ],
    }, { teamMemoryRoot: root }));
    assert.equal(orchestrate.refusal, null);
    assert.deepEqual(orchestrate.record.skills.optional, [
      'release',
    ]);
    assert.match(orchestrate.runContext, /- release \(id skill-release, revision \w{12}\): How a release is cut\. Activation: anyText publish\. Prerequisites: none\. skills\/process\/release\.md/);
    assert.deepEqual(orchestrate.record.skills.offered.map(item => item.name), [
      'release',
    ]);
    assert.match(orchestrate.record.skills.offered[0].revision, /^\w{12}$/);
  });

  it('records the skills the role receives from its agent definition, which Agent Pool injects', async () => {
    let root = localTeamMemory({
      'agents/developer.md': '---\nname: developer\nskills: [lint]\n---\nYou are the developer.',
      'skills/code/lint.md': 'Lint body: single quotes.',
    });
    let execute = await prepareRunContext(localInput({}, { teamMemoryRoot: root }));
    assert.equal(execute.record.skills.resolvedBy, 'local');
    assert.deepEqual(execute.record.skills.reasons, [
      {
        name: 'lint',
        source: 'agent-definition',
        reason: 'listed in the agent definition of developer',
      },
    ]);
  });

  it('leaves stage skills the Portal resolved locally to the Portal, so Agent Pool injects each body once', async () => {
    let root = localTeamMemory({
      'skills/process/release.md': 'Release body: bump, test, publish.',
    });
    let args = {
      cwd: '/tmp/skill-local-project',
      files: [],
      agent_slug: 'developer',
      stage: 'execute',
      prompt: 'Ship the parser',
      stage_skills: [
        'release',
      ],
    };
    let { preparation, refusal } = await prepareDelegationContext(
      { get: () => null, commit: () => {} },
      args,
      {
        teamMemory: null,
        workspace: null,
        projectId: null,
        config: {
          agentPortal: {
            teamMemoryRoot: root,
          },
        },
      },
    );
    assert.equal(refusal, null);
    assert.equal(preparation.skills.resolvedBy, 'local');
    assert.equal(args.stage_skills, undefined, 'Agent Pool would inject the same bodies a second time');
    assert.equal(args.team_instructions.split('Release body: bump, test, publish.').length - 1, 1);
  });
});
