import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

import { createCloudTeamMemory } from '../../src/node/team-memory/cloud-team-memory.js';
import { prepareRunContext } from '../../src/node/team-memory/run-preparation.js';

const CONVEYOR = 'workflows/ui/design-conveyor.md';
const AUDIT = 'workflows/ui/layout-audit.md';
const ROLE_ONLY = 'skills/ui/role-only.md';
const PROJECT_SKILL = 'workspace/shop/skills/checkout.md';
const CONTEXT = 'workspace/shop/context.md';
const FOCUS = 'workspace/shop/focus.md';
const FOREIGN = 'contexts/ui/other-product.md';

function idOf(path) {
  return `document-${path.replace(/\W/g, '-')}`.padEnd(24, '0');
}

function linkOf(path) {
  return `https://docs.google.com/document/d/${idOf(path)}/edit`;
}

function formatted(markdown) {
  return {
    'text/plain': markdown.replace(/^#+ /gm, ''),
    'text/markdown': markdown,
  };
}

function teamMemory(overrides = {}, { failRead = () => false, failRevision = () => false, related = [], ...options } = {}) {
  let texts = {
    'agents/orchestrator.md': `---\nname: orchestrator\nrole: orchestrator\n---\nFor design follow ${CONVEYOR}. See ${ROLE_ONLY} and skills/ui/not-there.md.`,
    'agents/ui-engineer.md': `---\nname: ui-engineer\nrole: executor\n---\nDesign work follows ${CONVEYOR}.`,
    [CONVEYOR]: 'Conveyor body.',
    [AUDIT]: 'Layout audit body.',
    [ROLE_ONLY]: 'Role only body.',
    [PROJECT_SKILL]: 'Checkout body.',
    [CONTEXT]: 'Shop context.',
    [FOCUS]: 'Shop focus.',
    [FOREIGN]: 'Other product context.',
    ...overrides,
  };
  let metadata = [
    CONVEYOR, linkOf(CONVEYOR), '---', 'id: design-conveyor', 'scope: provider', 'description: Design stages',
    ...(related.length ? ['related_contexts:', ...related.map(path => `- ${path}`)] : []), '---',
    AUDIT, linkOf(AUDIT), '---', 'id: layout-audit', 'scope: provider', 'description: Layout audit', '---',
    PROJECT_SKILL, linkOf(PROJECT_SKILL), '---', 'id: checkout', 'scope: project', 'description: Checkout', '---',
    CONTEXT, linkOf(CONTEXT), '---', 'id: shop', 'scope: project', 'activation:', 'anyText:', '- visual direction',
    'related_skills:', `- ${PROJECT_SKILL}`, 'related_workflows:', `- ${AUDIT}`, '---',
    FOREIGN, linkOf(FOREIGN), '---', 'id: other', 'scope: provider', 'activation:', 'anyText:', '- landing', '---',
  ].join('\n');
  let documents = new Map(Object.entries(texts).map(([path, text]) => [
    idOf(path),
    text,
  ]));
  documents.set(idOf('entry'), Object.keys(texts).map(path => `[${path}](${linkOf(path)})`).join('\n'));
  documents.set(idOf('metadata'), metadata);
  return createCloudTeamMemory({
    ...options,
    entryPoint: idOf('entry'),
    metadataCatalog: idOf('metadata'),
    readDocument: async (id, mimeType) => {
      if (await failRead(id, mimeType)) throw new Error('403 no access');
      let text = documents.get(id);
      return typeof text === 'string' ? text : text[mimeType];
    },
    readRevision: async (id) => {
      if (failRevision(id)) throw new Error('403 no access');
      return '1';
    },
  });
}

function prepare(args, memory = teamMemory(), config = {}) {
  return prepareRunContext({
    args: {
      cwd: os.tmpdir(),
      ...args,
    },
    project: {
      id: 'shop',
      name: 'shop',
    },
    workItem: {
      id: 'card-1',
      title: 'Build the landing page',
      body: 'A page that presents the product.',
    },
    memory,
    config,
  });
}

function sectionsOf(names, size = 300) {
  return names.map(name => `## ${name}\n${name} text. ${'x'.repeat(size)}`).join('\n');
}

describe('design workflow of a card without trigger words', () => {
  it('offers an orchestrator the workflows of its role text and of the project entry, with links', async () => {
    let { runContext, record } = await prepare({
      agent_slug: 'orchestrator',
      stage: 'orchestrate',
    });
    assert.deepEqual(record.skills.optional, [
      'layout-audit',
      'design-conveyor',
      'role-only',
    ]);
    assert.ok(runContext.includes(`- design-conveyor (id design-conveyor, revision 1): Design stages.`));
    assert.ok(runContext.includes(linkOf(CONVEYOR)));
    assert.match(runContext, /not loaded; read the one the task needs: workspace\/shop\/skills\/checkout\.md \(https/, 'a skill that cannot be selected by name is only linked');
    assert.doesNotMatch(runContext, /not-there/);
  });

  it('delivers the workflow in full when the stage or the orchestrator names it', async () => {
    for (let args of [
      {
        stage_skills: ['design-conveyor'],
      },
      {
        selected_skills: ['design-conveyor: the card makes a page'],
      },
    ]) {
      let { agentPrompt, record, refusal, runContext } = await prepare({
        agent_slug: 'ui-engineer',
        stage: 'execute',
        ...args,
      });
      assert.equal(refusal, null);
      assert.match(agentPrompt, /Conveyor body\./);
      assert.deepEqual(record.skills.delivered, ['design-conveyor']);
      assert.doesNotMatch(runContext, /not loaded; read the one/);
    }
  });

  it('keeps the run when a workflow named by the role or the project cannot be read', async () => {
    let unreadable = teamMemory({}, {
      failRevision: id => id === idOf(CONVEYOR) || id === idOf(AUDIT),
    });
    let { refusal, runContext } = await prepare({
      agent_slug: 'orchestrator',
    }, unreadable);
    assert.equal(refusal, null);
    assert.match(runContext, /- design-conveyor \(id design-conveyor, revision unknown\)/);
    let mandatory = await prepare({
      agent_slug: 'ui-engineer',
      stage: 'execute',
      stage_skills: ['design-conveyor'],
    }, unreadable);
    assert.equal(mandatory.refusal.reason, 'mandatory_context_unavailable');
  });

  it('names a document once, and not as unloaded when the prompt carries it', async () => {
    let { runContext, agentPrompt } = await prepare({
      agent_slug: 'orchestrator',
    }, teamMemory({
      'agents/orchestrator.md': `---\nname: orchestrator\nrole: orchestrator\n---\n{{skill:role-only}} See ${ROLE_ONLY} and ${PROJECT_SKILL}.`,
    }));
    assert.match(agentPrompt, /Role only body\./);
    assert.ok(!runContext.includes(ROLE_ONLY) && !runContext.includes('- role-only'));
    assert.equal(runContext.split(`${PROJECT_SKILL} (`).length, 2);
  });

  it('links the workflow an executor role names', async () => {
    let { runContext } = await prepare({
      agent_slug: 'ui-engineer',
      stage: 'execute',
    });
    assert.ok(runContext.includes(`${CONVEYOR} (${linkOf(CONVEYOR)})`));
  });
});

describe('project context of a run', () => {
  let limits = {
    maxBodyChars: 1500,
    maxProjectChars: 1150,
  };

  it('loads the own context by section next to a large foreign one, permissions and task first', async () => {
    let { runContext, record } = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({
      [CONTEXT]: `# Shop\nWhat the shop is.\n${sectionsOf(['Billing', 'Releases', 'Landing page', 'History'])}\n## Agent Permissions\nNever deploy.`,
      [FOREIGN]: 'y'.repeat(1400),
    }), limits);
    assert.deepEqual(record.contexts.loaded, [
      CONTEXT,
      FOCUS,
      FOREIGN,
    ]);
    assert.match(runContext, /# Shop\nWhat the shop is\./);
    assert.match(runContext, /Never deploy\./);
    assert.match(runContext, /Landing page text\./);
    assert.match(runContext, /Shop focus\./);
    assert.deepEqual(record.contexts.partial, [
      {
        path: CONTEXT,
        omitted: ['History'],
      },
    ]);
    assert.ok(runContext.includes(`Sections not loaded, read them in ${linkOf(CONTEXT)} when the task touches them: History.`));
    assert.doesNotMatch(runContext, /states permissions or restrictions and is not loaded/);
  });

  it('keeps the working profile next to permissions ahead of a task match and reports an oversized profile', async () => {
    let run = (size, heading = 'Working Profile') => prepare({ agent_slug: 'ui-engineer' }, teamMemory({
      [CONTEXT]: formatted([
        '# Shop',
        sectionsOf(['Landing page'], 800),
        `## ${heading}\nWorking Profile text. ${'x'.repeat(size)}`,
        '## Agent Permissions\nNever deploy.',
      ].join('\n')),
    }), limits);
    let { runContext } = await run(700);
    assert.match(runContext, /Working Profile text/);
    assert.match(runContext, /Never deploy/);
    assert.doesNotMatch(runContext, /Landing page text/);
    assert.match((await run(700, '**Working Profile**')).runContext, /Working Profile text/);
    let oversized = await run(1400, '**Working Profile**');
    assert.match(oversized.runContext, /Never deploy/);
    assert.ok(oversized.runContext.includes(`Working Profile is not loaded. Read it before choosing the environment: ${linkOf(CONTEXT)}`));
  });

  it('tells the run about permissions it did not receive, of the own and of a foreign context', async () => {
    let { runContext, record } = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({
      [CONTEXT]: `# Shop\nWhat the shop is.\n${sectionsOf(['Agent Permissions'], 2000)}`,
      [FOREIGN]: sectionsOf(['Restrictions'], 2000),
    }), limits);
    for (let [title, path] of [
      ['Agent Permissions', CONTEXT],
      ['Restrictions', FOREIGN],
    ]) {
      assert.ok(runContext.includes(`"${title}" of ${path} states permissions or restrictions and is not loaded. Read it before any action it may cover: ${linkOf(path)}`));
    }
    assert.deepEqual(record.contexts.linked, [FOREIGN]);
  });

  it('takes the sections of a formatted document from its Markdown export', async () => {
    let markdown = `# Shop\nWhat the shop is.\n${sectionsOf(['Landing page', 'History'], 700)}`;
    let { runContext } = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({
      [CONTEXT]: {
        'text/plain': markdown.replace(/^#+ /gm, ''),
        'text/markdown': markdown,
      },
    }), limits);
    assert.match(runContext, /## Landing page\nLanding page text\./);
    assert.match(runContext, /when the task touches them: History\./);
  });

  it('finds the permissions of a formatted document of another project', async () => {
    let { runContext } = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({
      [FOREIGN]: formatted(sectionsOf(['Restrictions', 'Colours'], 1000)),
    }), limits);
    assert.ok(runContext.includes(`"Restrictions" of ${FOREIGN} states permissions or restrictions and is not loaded.`));
  });

  it('gives the project context priority over the focus when both do not fit', async () => {
    let { runContext, record } = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({
      [CONTEXT]: formatted(`# Shop\nWhat the shop is.\n${sectionsOf(['Agent Permissions', 'Landing page'])}`),
      [FOCUS]: 'f'.repeat(600),
    }), limits);
    assert.deepEqual(record.contexts.loaded, [
      CONTEXT,
      FOREIGN,
    ]);
    assert.deepEqual(record.contexts.linked, [FOCUS]);
    assert.match(runContext, /Agent Permissions text\./);
    assert.ok(runContext.includes(`${FOCUS} is not loaded in full and no section of it was recognised as rules or permissions`));
  });

  it('keeps the run with a link and a notice when the Markdown export cannot be read', async () => {
    let failRead = (id, mimeType) => id === idOf(CONTEXT) && mimeType === 'text/markdown';
    let { refusal, record, runContext } = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({
      [CONTEXT]: 'z'.repeat(2000),
    }, {
      failRead,
    }), limits);
    assert.equal(refusal, null);
    assert.deepEqual(record.contexts.linked, [CONTEXT]);
    assert.match(runContext, /its rules were not checked\. Read them in the original before any action they may cover: https/);
    let unreadable = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({}, {
      failRead: id => id === idOf(CONTEXT),
    }), limits);
    assert.equal(unreadable.refusal.reason, 'mandatory_context_unavailable');
  });

  it('waits briefly for a Markdown export and does not ask again right after a failure', async () => {
    let reads = 0;
    let time = 0;
    let memory = teamMemory({
      [CONTEXT]: formatted(`# Shop\n${sectionsOf(['Landing page', 'Billing', 'History'], 600)}`),
    }, {
      now: () => time,
      headingsWaitMs: 20,
      failRead: (id, mimeType) => {
        if (mimeType !== 'text/markdown' || id !== idOf(CONTEXT)) return false;
        reads++;
        return reads === 1 ? new Promise(resolve => setTimeout(resolve, 200, true)) : false;
      },
    });
    let partialOf = async () => (await prepare({
      agent_slug: 'ui-engineer',
    }, memory, limits)).record.contexts.partial.length;
    let started = Date.now();
    assert.equal(await partialOf(), 0);
    assert.ok(Date.now() - started < 180, 'the run does not wait for the late export');
    assert.equal(await partialOf(), 0);
    assert.equal(reads, 1);
    await new Promise(resolve => setTimeout(resolve, 250));
    time += 11 * 60_000;
    assert.equal(await partialOf(), 1);
    assert.equal(reads, 2);
  });

  it('gives no notice for a context that a skill already delivers in full', async () => {
    let { runContext, record } = await prepare({
      agent_slug: 'ui-engineer',
      stage: 'execute',
      stage_skills: ['design-conveyor'],
    }, teamMemory({
      [FOREIGN]: 'y'.repeat(2000),
    }, {
      related: [FOREIGN],
    }), limits);
    assert.deepEqual(record.contexts.linked, []);
    assert.equal(runContext.split('y'.repeat(2000)).length, 2, 'it is delivered once');
    assert.doesNotMatch(runContext, /rules were not checked/);
  });

  it('recognises rule headings in the wordings in use', async () => {
    for (let title of ['Safety rules', 'Never do', 'Дозволи', 'Обмеження', 'Разрешения']) {
      let { runContext } = await prepare({
        agent_slug: 'ui-engineer',
      }, teamMemory({
        [CONTEXT]: `# Shop\n${sectionsOf(['Landing page', 'Billing', 'Releases', title])}`,
      }), limits);
      assert.ok(runContext.includes(`${title} text.`), `${title} is loaded first`);
      assert.doesNotMatch(runContext, /rules were not checked/);
    }
  });

  it('links a long context without sections', async () => {
    let { runContext, record } = await prepare({
      agent_slug: 'ui-engineer',
    }, teamMemory({
      [CONTEXT]: 'z'.repeat(2000),
    }), limits);
    assert.deepEqual(record.contexts.linked, [CONTEXT]);
    assert.ok(runContext.includes(`${CONTEXT} (read the original: ${linkOf(CONTEXT)})`));
  });
});
