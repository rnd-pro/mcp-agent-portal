import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { cardArtifacts } from '../../src/node/artifacts/card-artifacts.js';
import { cardEvidence } from '../../src/iso/workflow-card-facts.js';
import { git } from '../../src/node/git-command.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { contentHit } from '../../src/node/preview-publication/preview-content.js';
import { withoutLinks } from '../../src/node/preview-publication/preview-refusal.js';
import { createSiteRepository } from '../../src/node/preview-publication/site-repository.js';
import { COMMIT_ALLOWANCE, grantsAllowance, grantsLargeFiles } from '../../src/node/preview-publication/commit-allowance.js';
import { setCopyLimit } from '../../src/node/shared-copy/copy-limit.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { finishNotification } from '../../src/node/tracker-queue/board-report.js';
import { isProcessAlive } from '../../src/node/ops/process.js';
import { quotedProjectRule } from '../../src/node/team-memory/project-rule.js';
import { cardAlias } from '../../src/node/workflow-commit-gate.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createSiteFixture, gitIn, setIdentity } from './support/preview-site-fixture.js';
import './support/skip-disk-barrier.js';

// The restricted publication of a card's audited preview: the host pushes one preview to the site repository, once,
// and refuses everything the audit did not pass or that is not a preview.
describe('publication of an audited card preview', () => {
  let root;
  let stateGraph;
  let site;
  let settings;
  let worktree;
  let context;
  let service;
  let orchestrator = { principal: agentPrincipal({ slug: 'orchestrator' }) };
  let ruleText = 'Publish design previews of Example to the existing demo host (example/site main, unlisted link) without approval per preview.';
  let ruleEnd = 'Conditions: the rules of docs/previews.md, an independent audit before the host publishes. Exclusions: production deployment, other/site.';
  let permission = `Design previews. Mode: allowed within stated scope. ${ruleText} ${ruleEnd}`;
  let album = {
    slug: 'card-album',
    title: 'Card album',
    path: 'preview',
    permission,
  };

  // `gitWith` wraps the host's git, to lose an answer or stop between two steps.
  function start({ gitWith = git, waitMs = 60_000 } = {}) {
    service = createWorkflowBoardService({
      stateGraph,
      projectRoot: root,
      proxyManager: {
        requestFromChild: async () => ({ content: [] }),
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      previewPublication: {
        settings: () => settings,
        site: createSiteRepository({ git: gitWith }),
        waitMs,
      },
    });
  }

  function writeRules(...entries) {
    fs.writeFileSync(context, [
      '# Example',
      'Design previews of example/site are described here.',
      '## Agent Permissions',
      'This section is the only record of standing permissions.',
      ...entries.map(entry => `Agent Permissions · Owner 2026-01-02 · ${entry}`),
      'Agent Permissions · Owner 2026-01-02 · Releases. Mode: ask before execution. Publish releases of example/site.',
      '## Contracts',
      `Agent Permissions · Owner 2026-01-02 · ${permission.replace('Design', 'Old design')}`,
    ].join('\n\n'));
  }

  // The card starts from a commit that already holds the preview files.
  function commitAsBase() {
    gitIn(worktree, ['add', '-A']);
    gitIn(worktree, ['commit', '-q', '-m', 'chore: add the preview']);
    let card = service.getCard('card');
    let metadata = structuredClone(card.metadata);
    metadata.worktree.baseSha = gitIn(worktree, ['rev-parse', 'HEAD']);
    stateGraph.commit([{ op: 'set', path: 'workflowCards/card', value: { ...card, metadata } }], 'test:base');
  }

  function put(files) {
    for (let [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
      fs.writeFileSync(path.join(worktree, file), content);
    }
  }

  async function passAudit(signedBy = 'code-reviewer') {
    let { baseSha } = service.getCard('card').metadata.worktree;
    let artifactRevision = await workingContentRevision(worktree, baseSha);
    stateGraph.commit([{
      op: 'set',
      path: 'workflowChecks/card',
      value: {
        schema: 'workflow-checks/v1',
        cardId: 'card',
        checks: { audit: { status: 'passed', signedBy, artifactRevision, at: Date.now() } },
      },
    }], 'test:audit');
  }

  let ask = (preview = album, context = orchestrator) => service.commitCardForCard({ cardId: 'card', preview }, context);
  let previewOf = () => service.getCard('card').metadata.publication?.preview;
  let published = () => site.commits().filter(subject => subject.startsWith('feat(preview): publish'));

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-publication-')));
    stateGraph = new StateGraph({
      snapshotPath: path.join(root, 'state.json'),
      walPath: path.join(root, 'state.wal'),
      chatsDir: path.join(root, 'chats'),
    });
    context = path.join(root, 'memory/workspace/example-project/context.md');
    fs.mkdirSync(path.dirname(context), { recursive: true });
    writeRules(permission);
    process.env.AGENT_PORTAL_MEMORY_ROOT = path.join(root, 'memory');
    stateGraph.commit([{ op: 'set', path: 'projects/example', value: { id: 'example', name: 'example-project' } }], 'test:project');
    site = createSiteFixture(root);
    settings = { ...site.settings };
    worktree = path.join(root, 'worktree');
    fs.mkdirSync(worktree);
    gitIn(worktree, ['init', '-q', '-b', 'agent-portal/card']);
    setIdentity(worktree);
    fs.writeFileSync(path.join(worktree, '.gitignore'), 'ignored*\n');
    gitIn(worktree, ['add', '-A']);
    gitIn(worktree, ['commit', '-q', '-m', 'chore: start']);
    start();
    service.createOrUpdateCard({
      id: 'card',
      title: 'Card',
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      columnId: 'in-progress',
      owner: 'orchestrator',
      actor: 'test',
    });
    let card = service.getCard('card');
    stateGraph.commit([{
      op: 'set',
      path: 'workflowCards/card',
      value: {
        ...card,
        projectId: 'example',
        metadata: {
          ...card.metadata,
          implementedByAgents: ['designer'],
          worktree: {
            path: worktree,
            branch: 'agent-portal/card',
            baseRef: 'main',
            baseSha: gitIn(worktree, ['rev-parse', 'HEAD']),
            repoRoot: worktree,
          },
        },
      },
    }], 'test:worktree');
    put({
      'preview/one.webp': 'image one\0',
      'preview/two.webp': 'image two\0',
    });
    await passAudit();
  });

  afterEach(async () => {
    await stateGraph.flushChatWrites();
    stateGraph.flush();
    delete process.env.AGENT_PORTAL_MEMORY_ROOT;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('publishes an album once and records its link, type, source revision and time', async () => {
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    let preview = previewOf();
    let share = site.read('shares.json').shares.at(-1);
    assert.equal(preview.state, 'published');
    assert.equal(preview.link, `https://previews.example.com/p/${share.token}/card-album/`);
    assert.equal(preview.rule.document, 'workspace/example-project/context.md');
    assert.equal(preview.rule.quote, permission);
    assert.ok(site.history().includes(`Permission: ${preview.rule.document}@${preview.rule.revision}`));
    assert.equal(site.history().includes(permission), false, 'the rule itself stays on the card');
    assert.equal(preview.sourceRevision, await workingContentRevision(worktree, service.getCard('card').metadata.worktree.baseSha));
    assert.ok(preview.publishedAt);
    assert.equal(finishNotification(service.getCard('card'), null).notification, `Preview: ${preview.link}`);

    let again = await ask();
    assert.equal(again.repeated, true);
    assert.equal(published().length, 1);
    assert.equal(site.history().includes(share.token), false, 'the token stays out of the commit messages');
    assert.equal(fs.readFileSync(path.join(site.checkout, 'unfinished.txt'), 'utf8'), 'left alone');
    assert.equal(gitIn(site.checkout, ['worktree', 'list']).split('\n').length, 1, 'no temporary checkout is left');
  });

  it('publishes the audited preview of a card that also changed a submodule, until that submodule moves on', async () => {
    let library = path.join(root, 'library');
    fs.mkdirSync(library);
    gitIn(library, ['init', '-q', '-b', 'main']);
    setIdentity(library);
    fs.writeFileSync(path.join(library, 'x.js'), 'one');
    gitIn(library, ['add', '-A']);
    gitIn(library, ['commit', '-q', '-m', 'chore: start']);
    gitIn(worktree, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'vendor/lib']);
    commitAsBase();
    put({ 'preview/one.webp': 'image three\0', 'vendor/lib/x.js': 'two' });
    await passAudit();

    put({ 'vendor/lib/x.js': 'three' });
    assert.equal((await ask()).ok, false, 'the submodule changed after the audit');
    put({ 'vendor/lib/x.js': 'two' });
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    let { baseSha } = service.getCard('card').metadata.worktree;
    assert.equal(previewOf().sourceRevision, await workingContentRevision(worktree, baseSha));
  });

  it('publishes an interactive build and keeps the link for the next audited revision', async () => {
    let interactive = { ...album, slug: 'card-app', path: 'build' };
    put({
      'build/index.html': '<!doctype html><head><title>App</title></head><script src="./app.js"></script>',
      'build/app.js': 'let version = 1;',
    });
    await passAudit();
    let first = await ask(interactive);
    assert.equal(first.ok, true, first.reason);
    put({ 'build/app.js': 'let version = 2;' });
    assert.equal((await ask(interactive)).error, 'audit_required', 'content changed after the audit');
    assert.equal(published().length, 1);

    await passAudit();
    let second = await ask({ ...interactive, title: 'Renamed' });
    assert.equal(second.ok, true, second.reason);
    assert.equal(second.preview.link, first.preview.link);
    assert.equal(site.show('apps/card-app/app.js').toString(), 'let version = 2;');
    assert.equal(site.read('apps.registry.json').demos.find(demo => demo.slug === 'card-app').title, 'Renamed');
    assert.equal(published().length, 2);
  });

  it('refuses a worker, a missing audit, a self-signed audit and a switched-off host', async () => {
    assert.equal((await ask(album, { principal: agentPrincipal({ slug: 'designer' }) })).error, 'executor_may_not_commit');
    assert.equal((await ask(album, { principal: agentPrincipal({ slug: 'someone' }) })).error, 'orchestrator_required');
    for (let signer of ['daemon', 'designer']) {
      await passAudit(signer);
      assert.equal((await ask()).error, 'audit_required', signer);
    }
    stateGraph.commit([{ op: 'delete', path: 'workflowChecks/card' }], 'test:no-audit');
    assert.equal((await ask()).error, 'audit_required');
    await passAudit();
    settings = undefined;
    assert.equal((await ask()).error, 'feature_off');
    settings = { ...site.settings, checkout: '' };
    assert.match((await ask()).reason, /checkout/);
    settings = { ...site.settings, paths: ['shares.json'] };
    assert.match((await ask()).reason, /paths/);
    assert.equal(published().length, 0);
  });

  it('refuses everything that is not this kind of preview', async () => {
    let refusal = async (patch, files = {}) => {
      put(files);
      await passAudit();
      let answer = await ask({ ...album, ...patch });
      for (let file of Object.keys(files)) fs.rmSync(path.join(worktree, file));
      return answer.error;
    };
    assert.equal(await refusal({ slug: '../older' }), 'invalid_slug');
    assert.equal(await refusal({ title: '' }), 'invalid_title');
    assert.equal(await refusal({ path: '..' }), 'outside_preview');
    assert.equal(await refusal({ path: '.' }), 'outside_preview');
    assert.equal(await refusal({ path: 'absent' }), 'invalid_path');
    assert.equal(await refusal({}, { 'preview/ignored.webp': 'image' }), 'not_audited');
    assert.equal(await refusal({}, { 'preview/.env': 'A=1' }), 'content_refused');
    assert.equal(await refusal({ slug: 'older' }), 'slug_taken');
    fs.symlinkSync(path.join(root, 'state.json'), path.join(worktree, 'preview/link.webp'));
    assert.equal(await refusal({}), 'outside_preview');
    fs.rmSync(path.join(worktree, 'preview/link.webp'));
    fs.symlinkSync(root, path.join(worktree, 'linked'));
    assert.equal(await refusal({ path: 'linked/worktree/preview' }), 'outside_preview');
    assert.equal(published().length, 0);
  });

  it('publishes only under a rule the project context holds now', async () => {
    let denied = async quote => {
      let answer = await ask({ ...album, permission: quote });
      assert.equal(answer.error, 'owner_decision_required', String(quote));
      assert.match(answer.next, /needs_human/);
    };
    await denied(undefined);
    await denied('');
    await denied(ruleText);
    await denied(`Mode: allowed within stated scope. ${ruleText}`);
    await denied(permission.replace('Design', 'Old design'));
    await denied('Releases. Mode: ask before execution. Publish releases of example/site.');
    writeRules(`${permission}\n\nSuspended until further notice.`);
    await denied(permission);
    writeRules(permission);
    let answer = await ask({ ...album, permission: `Agent Permissions · Owner 2026-01-02 · ${permission}` });
    assert.equal(answer.ok, true, answer.reason);
    writeRules();
    await denied(permission);
    assert.equal((await ask({ remove: true, permission })).error, 'owner_decision_required');
    assert.equal(published().length, 1);
  });

  it('accepts only an allowing rule that names exactly this repository in its scope', async () => {
    let denied = [
      permission.replace('example/site', 'example/site-two'),
      permission.replace('example/site', 'my-example/site'),
      permission.replace('example/site', 'example/site/docs'),
      permission.replace('example/site', 'example/site.docs'),
      permission.replace('example/site main', 'the demo host').replace('other/site', 'example/site'),
      permission.replace('example/site main', 'the demo host').replace('docs/previews.md', 'example/site'),
      permission.replace('allowed within stated scope', 'prohibited'),
      permission.replace('allowed within stated scope', 'ask before execution'),
      permission.replace('stated scope.', 'stated scope after an answer of the owner.'),
      permission.replace('Conditions:', 'Mode: ask before execution. Conditions:'),
      permission.replace('Design previews.', 'Releases.'),
      permission.replace('Design previews.', 'Design previews withdrawn.'),
      `Other. Mode: prohibited. None.\n\n### Withdrawn\n\nAgent Permissions · Owner 2026-01-02 · ${permission}`,
      `Other. Mode: prohibited. None.\n\nWithdrawn\n---\n\nAgent Permissions · Owner 2026-01-02 · ${permission}`,
      `Other. Mode: prohibited. None.\n\n\`\`\`text\nAgent Permissions · Owner 2026-01-02 · ${permission}\n\`\`\``,
      `Other. Mode: prohibited. None.\n\n- \`\`\`text\n  Agent Permissions · Owner 2026-01-02 · ${permission}\n  \`\`\``,
      `Other. Mode: prohibited. None.\n\n- \`\`\`\n  code\n\n\`\`\`\nAgent Permissions · Owner 2026-01-02 · ${permission}\n\`\`\``,
      `Other. Mode: prohibited. None.\n\n~~~~\n~~~\nAgent Permissions · Owner 2026-01-02 · ${permission}\n~~~~`,
      `Other. Mode: prohibited. None.\n\n<!--\nAgent Permissions · Owner 2026-01-02 · ${permission}\n-->`,
      `Other. Mode: prohibited. None.\n\n<!-- not closed\nAgent Permissions · Owner 2026-01-02 · ${permission}`,
      'Previews. Forbidden: never publish design previews to example/site without approval of the owner, whatever the case is.',
      'Previews. Pushes to example/site need an explicit answer of the owner, every time and for everyone.',
    ];
    for (let entry of denied) {
      writeRules(entry);
      let quote = entry.split(' · ').at(-1).split(/\n+ *(?:```|~~~|-->)/)[0];
      assert.equal((await ask({ ...album, permission: quote })).error, 'owner_decision_required', entry);
    }
    assert.equal(published().length, 0);
  });

  it('reads a fence closed with one space as closed', async () => {
    let other = 'Other. Mode: prohibited. None.';
    let entry = `Agent Permissions · Owner 2026-01-02 · ${permission}`;
    let counts = async text => {
      writeRules(`${other}\n\n${text}`);
      return Boolean(await quotedProjectRule({ name: 'example-project' }, permission, 'example/site', { memory: null }));
    };
    for (let fence of ['```', '~~~']) {
      for (let open of [fence, ` ${fence}`]) {
        let block = `${open}\ncode\n ${fence}\n\n`;
        assert.equal(await counts(`${block}${open}\n${entry}\n${open}`), false, `example after ${block}`);
        assert.equal(await counts(`${block}${entry}`), true, `entry after ${block}`);
      }
    }
  });

  it('stops before the push when the rule, the settings or the audit are gone', async () => {
    let revoke;
    start({
      gitWith: async (args, ...rest) => {
        let result = await git(args, ...rest);
        if (args[0] === 'commit') revoke();
        return result;
      },
    });
    let revocations = {
      owner_decision_required: () => writeRules(),
      feature_off: () => {
        settings = { ...settings, enabled: false };
      },
      settings_changed: () => {
        settings = { ...settings, branch: 'other' };
      },
      audit_required: () => stateGraph.commit([{ op: 'delete', path: 'workflowChecks/card' }], 'test:no-audit'),
    };
    for (let [code, action] of Object.entries(revocations)) {
      revoke = action;
      assert.equal((await ask()).error, code);
      writeRules(permission);
      settings = { ...site.settings };
    }
    assert.equal(published().length, 0);
  });

  it('refuses bytes that were in the folder only while it was copied', async () => {
    let one = path.join(worktree, 'preview/one.webp');
    let swapped = async () => {
      let { lstat, mkdir } = fsPromises;
      let body = fs.readFileSync(one);
      mock.method(fsPromises, 'lstat', async (file, ...rest) => {
        if (file === one) fs.writeFileSync(one, 'not audited');
        return lstat(file, ...rest);
      });
      let restored = false;
      mock.method(fsPromises, 'mkdir', async (dir, ...rest) => {
        // The state graph makes its own folder on a timer; only the copy comes after the swapped bytes were read.
        if (path.basename(path.dirname(dir)).startsWith('portal-preview-')) {
          fs.writeFileSync(one, body);
          restored = true;
        }
        return mkdir(dir, ...rest);
      });
      let answer = await ask();
      mock.restoreAll();
      assert.equal(restored, true);
      assert.deepEqual(fs.readFileSync(one), body);
      return answer.error;
    };
    assert.equal(await swapped(), 'audit_required');
    commitAsBase();
    put({ 'preview/two.webp': 'image two, again\0' });
    await passAudit();
    assert.equal(await swapped(), 'not_audited');
    assert.equal(published().length, 0);
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
  });

  it('refuses a copy that changed while the site command ran', async () => {
    let script = site.show('scripts/preview.mjs');
    for (let change of ["fs.writeFileSync(source + '/one.webp', 'other');", 'fs.rmSync(source, { recursive: true });']) {
      site.pushOther({
        'scripts/preview.mjs': `${script}\n${change}`,
      });
      assert.equal((await ask()).error, 'copy_changed', change);
    }
    assert.equal(published().length, 0);
  });

  it('publishes an unchanged executable file', async () => {
    fs.chmodSync(path.join(worktree, 'preview/one.webp'), 0o755);
    commitAsBase();
    put({ 'preview/two.webp': 'image two, again\0' });
    await passAudit();
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
  });

  it('refuses a site checkout that pushes to more than one address', async () => {
    gitIn(site.checkout, ['remote', 'set-url', '--add', '--push', 'origin', path.join(root, 'other/site.git')]);
    gitIn(site.checkout, ['remote', 'set-url', '--add', '--push', 'origin', site.bare]);
    let answer = await ask();
    assert.equal(answer.error, 'site_unavailable');
    assert.match(answer.reason, /more than one/);
  });

  it('publishes an unchanged file whose checkout differs from its blob', async () => {
    put({ '.gitattributes': '*.txt text eol=crlf\n', 'preview/note.txt': 'one\r\ntwo\r\n' });
    commitAsBase();
    put({ 'preview/two.webp': 'image two, again\0' });
    await passAudit();
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
  });

  it('refuses index flags that hide a change from the audit', async () => {
    commitAsBase();
    put({ 'preview/two.webp': 'image two, again\0' });
    for (let flag of ['assume-unchanged', 'skip-worktree']) {
      gitIn(worktree, ['update-index', `--${flag}`, 'preview/one.webp']);
      await passAudit();
      put({ 'preview/one.webp': 'not audited' });
      assert.equal((await ask()).error, 'not_audited', flag);
      put({ 'preview/one.webp': 'image one\0' });
      gitIn(worktree, ['update-index', `--no-${flag}`, 'preview/one.webp']);
    }
    assert.equal(published().length, 0);
  });

  it('reads the rule from Team Memory in the cloud when it is configured', async () => {
    let document = 'workspace/example-project/context.md';
    let memory = {
      open: () => ({
        paths: async () => [document],
        documentByPath: async name => ({ path: name, text: `\ufeff\\#\\# Agent Permissions\r\n\r\nAgent Permissions · Owner 2026-01-02 · ${permission}\r\n`, revision: '7' }),
      }),
    };
    let find = (project, quote = permission) => quotedProjectRule(project, quote, 'example/site', { memory });
    assert.deepEqual(await find({ name: 'example-project' }), { document, revision: '7', quote: permission });
    assert.deepEqual(await find({ name: 'other' }), { missing: 'unknown' });
    assert.deepEqual(await find(null), { missing: 'unknown' });
    assert.equal(await find({ name: 'example-project' }, `${permission} Always.`), null);
  });

  it('finds a registered project by its name in a renamed checkout and names an unknown or ambiguous one', async () => {
    let document = 'workspace/example-project/context.md';
    let text = `# Example\n\n## Agent Permissions\n\nAgent Permissions · Owner 2026-01-02 · ${permission}\n`;
    let cloud = keys => ({
      open: () => ({
        paths: async () => keys,
        documentByPath: async name => ({ path: name, text, revision: '7' }),
      }),
    });
    let renamed = { name: 'Example Project', path: '/work/checkouts/renamed-folder' };
    let find = (project, quote, memory) => quotedProjectRule(project, quote, 'example/site', { memory, root: null });
    assert.deepEqual(await find(renamed, permission, cloud([document])), { document, revision: '7', quote: permission });
    assert.equal((await quotedProjectRule(renamed, permission, 'example/site', { memory: null, root: path.join(root, 'memory') })).document, document);
    assert.equal(await find(renamed, permission.replace('design previews', 'design preview'), cloud([document])), null);
    assert.deepEqual(await find({ name: 'Other Project' }, permission, cloud([document])), { missing: 'unknown' });
    let ambiguous = cloud([document, 'workspace/EXAMPLE-PROJECT/context.md']);
    assert.deepEqual(await find({ name: 'Example Project', path: '/work/example-project' }, permission, ambiguous), { missing: 'ambiguous' });
    for (let project of [renamed, { name: 'Other', teamMemoryKey: 'example-project' }]) {
      assert.deepEqual(await find(project, permission, cloud([document, document])), { missing: 'ambiguous' }, 'two documents of one path');
    }
  });

  it('uses the stored workspace key of a project alone, whatever its name and folder are', async () => {
    let projectIs = value => stateGraph.commit([{
      op: 'set',
      path: 'projects/example',
      value: {
        id: 'example',
        ...value,
      },
    }], 'test:project');
    projectIs({
      name: 'Example Project',
      path: '/work/example-project',
      teamMemoryKey: 'gone-project',
    });
    let refused = await ask();
    assert.equal(refused.error, 'project_context_not_found');
    assert.match(refused.reason, /set for this card's project has no context/);
    assert.equal(refused.next, undefined);

    projectIs({
      name: 'Another Name',
      path: '/work/renamed-folder',
      teamMemoryKey: 'example-project',
    });
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(published().length, 1);
  });

  it('refuses a card whose project matches no workspace, names the cause and does not ask the owner', async () => {
    stateGraph.commit([{ op: 'set', path: 'projects/example', value: { id: 'example', name: 'Unknown Project' } }], 'test:project');
    let answer = await ask();
    assert.equal(answer.error, 'project_context_not_found');
    assert.match(answer.reason, /no Team Memory workspace matches/);
    assert.equal(answer.next, undefined);
    assert.equal(published().length, 0);
  });

  it('refuses private content without repeating it', async () => {
    let secret = ['ghp', 'a1B2'.repeat(6)].join('_');
    let hits = {
      [`let key = '${secret}';`]: 'access key',
      'mail person@company.io': 'email address',
      [`open file://${['', 'Users', 'person', 'work', 'a.png'].join('/')}`]: 'local absolute path',
      'see https://docs.google.com/document/d/abc/edit': 'private document link',
    };
    for (let [text, label] of Object.entries(hits)) assert.equal(contentHit(text), label);
    assert.equal(contentHit('./icon@2x.png user@example.com https://site.example/home/page/'), null);
    let id = 'x7Qe9aKp' + '2mN4';
    let uuid = '01234567-89ab-cdef-0123-456789abcdef';
    let filler = 'a1B2'.repeat(9);
    let more = [
      `{"api_key": "${filler}"}`, '{"password":"correct-horse-7"}', `client_secret=${filler}`, `{"clientSecret":"${filler}"}`, `db_password: '${filler}'`,
      ['github', 'pat', filler].join('_'), ['sk', 'live', filler].join('_'), ['npm', filler].join('_'), ['GOCSPX', filler].join('-'),
      `file://${['', 'Users', 'person'].join('/')}`, 'open ~/.config/tool', 'open "~/Documents/plan"', '/Volumes/Disk',
      `https://demo.example.com/p/${id}/older/`, `href="/p/${id}/older/"`, `https://chat.example.com/chat/${uuid}`, `https://chat.example.com/public/artifacts/${uuid}`,
      `glpat-${filler}`, ['hf', filler].join('_'), ['sbp', '0a1b2c3d'.repeat(5)].join('_'), ['whsec', filler].join('_'), `https://hooks.slack.com/services/T01/B02/${filler}`,
      `//registry.example.com/:_authToken=${uuid}`, `aws_secret_access_key = ${filler}`, `{"SecretAccessKey":"${filler}"}`, `token: ${filler}`, `{"token":"${filler}"}`, `token: ${'0a1b2c3d'.repeat(4)}`, `token=${uuid}`, `{"token":"aB3-${filler}"}`,
      `-----BEGIN ${'ENCRYPTED'} PRIVATE KEY-----`, `Authorization: Basic ${filler}`, `{"Authorization":"Basic ${filler}"}`, 'postgres://app:pass@db.example.com/x',
      'http://localhost:5173/', 'http://127.0.0.1:8080', 'http://192.168.1.20/', 'ws://10.0.0.5:9000', 'http://printer.local/',
    ];
    for (let text of more) assert.ok(contentHit(text), text);
    let random = 'Ab3dEf6hIjK9mNoPqR2tUv';
    let hex = '0a1b2c3d4e5f';
    let shapes = [
      ['SG', random, random], ['hvs', random], ['s', random], ['dp', 'pt', random], ['sk', `eyJ${random}`, random], ['v4', 'local', random], ['ab12cd', random.slice(0, 16)], [`v1.0-${hex}-${hex}`],
      [`sha256~${random}`], ['Ab3d-Ef6h-IjK9-mNo4-PqR2'], ['a1b2c3d4-e5f6a7b8-c9d0e1f2'], ['1234-5678-9012-3456-7890'], ['Ab3dEf/hIjKlmN+PqRstU=='], ['Ab3dEf_hIjKlmN-PqRstUv'],
    ];
    for (let shape of shapes) {
      for (let name of ['token', 'api_token', 'bot_token']) assert.ok(contentHit(`{"${name}":"${shape.join('.')}"}`), `${name} ${shape}`);
    }
    assert.ok(contentHit(`${`eyJ${random.repeat(200)}`}.${random}.${random}`));
    let ordinary = [
      'let base = "http://localhost"; /^localhost$/.test(host)', 'if (!~/x/.exec(y)) return ~/a/', 'import "~/components/a.js"',
      'import "./p/PanelView/index.js"', 'https://www.example.org/p/release-2026-notes/', 'M10.1.2.3 4 10.20.30.40', '{"password":"Password"}', 'type="password" password:e.password', 'clientSecret = process.env.EXAMPLE_CLIENT_SECRET', 'refreshToken: tokens.refresh_token', 'token:e.nextToken()', 'token = tokens.next.value.toString()', 'Authorization: `Basic ${encoded}`', 'https://example.com:8080/@scope/a',
      'data-token="color.background.neutral.200"', 'token: "--color-surface-2-strong"', 'token: "color_background_neutral_200"', 'token = this.tokens.list2.current.value', 'token="md.sys.color.primary-container-90"',
    ];
    for (let text of ordinary) assert.equal(contentHit(text), null, text);
    for (let body of ['<p>person@company.io</p>\0', 'person@comp\0any.io', Buffer.from('mail person@company.io', 'utf16le')]) {
      put({ 'preview/page.html': body });
      await passAudit();
      assert.match((await ask()).reason, /page\.html contains: email address/);
    }
    fs.rmSync(path.join(worktree, 'preview/page.html'));
    put({ 'preview/three.webp': `${secret}\0` });
    await passAudit();
    let answer = await ask();
    assert.equal(answer.error, 'content_refused');
    assert.match(answer.reason, /three\.webp/);
    assert.equal(answer.reason.includes(secret), false);
  });

  it('searches hostile text in linear time', () => {
    let started = performance.now();
    for (let part of ['token=', 'x_secret=', 'x_password=', 'x-api_key=', 'token=a-', '-eyJaaaaaaaa']) contentHit(part.repeat(1_000_000 / part.length));
    assert.ok(performance.now() - started < 10_000);
  });

  it('covers a file with a non-ASCII name by the audited revision', async () => {
    put({ 'preview/экран.webp': 'image\0' });
    await passAudit();
    put({ 'preview/экран.webp': 'other image\0' });
    assert.equal((await ask()).error, 'audit_required');
  });

  it('publishes once after a stop between the commit and the push', async () => {
    let stopped = false;
    start({
      gitWith: async (args, ...rest) => {
        if (args[0] !== 'push' || stopped) return git(args, ...rest);
        stopped = true;
        throw new Error('the process ended');
      },
    });
    assert.equal((await ask()).ok, false);
    assert.equal(published().length, 0);
    start();
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(published().length, 1);
    assert.equal(site.read('shares.json').shares.length, 2);
  });

  it('recognizes a push whose answer was lost', async () => {
    start({
      gitWith: async (args, ...rest) => {
        let result = await git(args, ...rest);
        return args[0] === 'push' ? { ...result, ok: false, stdout: '', stderr: '' } : result;
      },
    });
    assert.equal((await ask()).error, 'push_failed');
    assert.equal((await ask({ ...album, slug: 'other-slug' })).error, 'slug_changed');
    start();
    let answer = await ask();
    assert.equal(answer.repeated, true, answer.reason);
    assert.equal(answer.preview.state, 'published');
    assert.equal(published().length, 1);
  });

  it('never pushes over a branch that moved; the next request keeps the other change', async () => {
    let moved = false;
    start({
      gitWith: async (args, ...rest) => {
        if (args[0] === 'push' && !moved) {
          moved = true;
          site.pushOther({ 'docs/note.md': 'note' });
        }
        return git(args, ...rest);
      },
    });
    assert.equal((await ask()).error, 'push_failed');
    assert.equal(published().length, 0);
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.deepEqual(site.commits().slice(0, 2), ['feat(preview): publish card-album', 'docs: change by someone else']);
    assert.equal(site.show('docs/note.md').toString(), 'note');
  });

  it('passes a push hook of the host only with the configured variable, which the site command does not see', async () => {
    let seen = path.join(root, 'seen-by-command');
    fs.writeFileSync(path.join(site.checkout, '.git/hooks/pre-push'), '#!/bin/sh\n[ "$EXAMPLE_CONFIRM_PUSH" = yes ] && exit 0\necho "Push stopped: confirm it" >&2\nexit 1\n', { mode: 0o755 });
    site.pushOther({
      'scripts/preview.mjs': `${site.show('scripts/preview.mjs')}\nfs.appendFileSync(${JSON.stringify(seen)}, String(process.env.EXAMPLE_CONFIRM_PUSH));`,
    });
    let answer = await ask();
    assert.equal(answer.error, 'push_failed');
    assert.match(answer.reason, /Push stopped: confirm it/);
    assert.equal(published().length, 0);

    settings = { ...site.settings, pushEnvironment: { EXAMPLE_CONFIRM_PUSH: 'yes' } };
    answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(fs.readFileSync(seen, 'utf8'), 'undefinedundefined');
    assert.equal(process.env.EXAMPLE_CONFIRM_PUSH, undefined);
  });

  it('gives the site command no other variables of the host', async () => {
    let seen = path.join(root, 'seen-by-command');
    site.pushOther({
      'scripts/preview.mjs': `${site.show('scripts/preview.mjs')}\nfs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));`,
    });
    process.env.EXAMPLE_HOST_SECRET = 'value';
    let answer = await ask();
    delete process.env.EXAMPLE_HOST_SECRET;
    assert.equal(answer.ok, true, answer.reason);
    let env = JSON.parse(fs.readFileSync(seen, 'utf8'));
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.EXAMPLE_HOST_SECRET, undefined);
    assert.equal(env.AGENT_PORTAL_MEMORY_ROOT, undefined);
  });

  it('refuses invalid push variables and a name too long for the commit before the site runs', async () => {
    let seen = path.join(root, 'command-ran');
    settings = { ...site.settings, command: ['touch', seen] };
    assert.equal((await ask({ ...album, slug: 'a'.repeat(60) })).error, 'invalid_slug');
    assert.equal(fs.existsSync(seen), false);
    for (let pushEnvironment of ['A=1', ['A'], null, { A: 1 }, { 'A B': '1' }, { GIT_DIR: '/x' }]) {
      settings = { ...site.settings, pushEnvironment };
      assert.match((await ask()).reason, /lacks.*pushEnvironment|pushEnvironment/, JSON.stringify(pushEnvironment));
    }
    assert.equal(published().length, 0);
  });

  it('names a command this host cannot start', async () => {
    settings = { ...site.settings, command: ['no-such-tool-here'] };
    let answer = await ask();
    assert.equal(answer.error, 'site_command_failed');
    assert.match(answer.reason, /no-such-tool-here/);
  });

  it('never overwrites a preview someone else changed', async () => {
    await ask();
    site.pushOther({ 'apps/card-album/extra.txt': 'by hand' });
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    assert.equal((await ask()).error, 'slug_taken');
  });

  it('refuses a site command that reaches past the preview, drops a file, fails or prints no link', async () => {
    let script = site.show('scripts/preview.mjs').toString();
    site.pushOther({ 'scripts/preview.mjs': `${script}\nfs.writeFileSync('package.json', '{}');` });
    assert.equal((await ask()).error, 'foreign_change');
    site.pushOther({ 'scripts/preview.mjs': `${script}\nconsole.log('done');` });
    assert.equal((await ask()).error, 'site_command_failed');
    site.pushOther({ 'scripts/preview.mjs': script });
    put({ 'preview/coverage/one.webp': 'image' });
    await passAudit();
    assert.equal((await ask()).error, 'invalid_preview');
    fs.rmSync(path.join(worktree, 'preview/coverage'), { recursive: true });
    await passAudit();
    site.pushOther({ broken: '' });
    let answer = await ask();
    assert.equal(answer.error, 'site_command_failed');
    assert.match(answer.reason, /checks of the site failed for \[link\]/);
    assert.equal(published().length, 0);
  });

  it('removes one publication; an agent cannot publish it under a new link', async () => {
    let { link } = (await ask()).preview;
    let removed = await ask({ remove: true, permission });
    assert.equal(removed.ok, true, removed.reason);
    assert.equal(previewOf().state, 'removed');
    assert.equal(site.read('shares.json').shares.at(-1).revoked, true);
    assert.equal(previewOf().verification.action, 'remove');
    assert.equal(previewOf().verification.state, 'verified');
    assert.equal(previewOf().verification.revision, null);
    assert.equal(site.read('shares.json').shares[0].revoked, false);
    assert.equal((await ask({ remove: true, permission })).repeated, true);

    let before = previewOf();
    assert.equal((await ask()).error, 'owner_decision_required');
    let { reason, ...kept } = previewOf();
    assert.match(reason, /only a person/);
    assert.deepEqual({ ...kept, reason: before.reason }, before, 'a refusal leaves the removal and its evidence');
    let renewed = await ask(album, {});
    assert.equal(renewed.ok, true, renewed.reason);
    assert.notEqual(renewed.preview.link, link);
  });

  let stillOpen = {
    exitCode: 2,
    checks: {
      page: 'pending',
    },
    problemCount: 1,
    problems: [
      {
        check: 'page',
        reason: 'the link: HTTP 200',
      },
    ],
  };

  // Every place that shows the link to a person: the artifact lists and column, the card page and the finish message.
  function shownPreview(card) {
    let ofPreview = ({ kind }) => kind === 'preview';
    return {
      artifacts: cardArtifacts(card).filter(ofPreview).map(entry => entry.link),
      evidence: cardEvidence(card).filter(ofPreview).map(entry => entry.ref),
      message: finishNotification(card, null).notification,
    };
  }

  function shownAs(link = null) {
    return {
      artifacts: link ? [link] : [],
      evidence: link ? [link] : [],
      message: link ? `Preview: ${link}` : undefined,
    };
  }

  it('remembers a requested removal that could not be confirmed, until the preview is published again', async () => {
    let { link } = (await ask()).preview;
    let shown = () => shownPreview(service.getCard('card'));
    assert.deepEqual(shown(), shownAs(link));

    site.setLive(stillOpen);
    assert.equal((await ask({ remove: true, permission })).error, 'verification_pending');
    assert.equal(previewOf().link, link);
    assert.deepEqual(shown(), shownAs());

    site.setLive({});
    assert.equal((await ask({ remove: true, permission })).ok, true);
    let renewed = await ask(album, {});
    assert.deepEqual(shown(), shownAs(renewed.preview.link));
  });

  it('knows an unconfirmed removal of an earlier version by the reason it left, and no other failure', async () => {
    let { link } = (await ask()).preview;
    site.setLive(stillOpen);
    await ask({ remove: true, permission });
    let card = service.getCard('card');
    let { removalRequestedAt, ...earlier } = card.metadata.publication.preview;
    earlier.reason = 'the change is on the site branch, but the live check failed: the removed link still answers HTTP 200; ask again to repeat the check';
    let cardWith = preview => ({
      ...card,
      metadata: {
        ...card.metadata,
        publication: {
          ...card.metadata.publication,
          preview,
        },
      },
    });

    assert.ok(removalRequestedAt);
    assert.equal(earlier.state, 'not_confirmed');
    assert.deepEqual(shownPreview(cardWith(earlier)), shownAs());
    assert.deepEqual(shownPreview(cardWith({
      ...earlier,
      reason: 'the change is on the site branch, but the live check failed: the site could not be reached; ask again to repeat the check',
    })), shownAs(link));

    for (let state of ['not_confirmed', 'removing']) {
      stateGraph.merge('workflowCards/card', cardWith({
        ...earlier,
        state,
        removalRequestedAt: null,
      }), 'test');
      assert.equal((await ask(album, {})).error, 'verification_pending');
      assert.equal(previewOf().reason.includes('removed link'), false);
      assert.deepEqual(shownPreview(service.getCard('card')), shownAs());
    }
  });

  it('keeps the evidence of the site command, taken in a clean checkout of the pushed commit', async () => {
    process.env.EXAMPLE_HOST_SECRET = 'value';
    let answer = await ask();
    delete process.env.EXAMPLE_HOST_SECRET;
    assert.equal(answer.ok, true, answer.reason);
    let head = gitIn(site.bare, ['rev-parse', 'main']);
    assert.deepEqual(answer.preview.verification, {
      state: 'verified',
      action: 'publish',
      commit: head,
      revision: previewOf().contentHash,
      pageSha256: 'ab'.repeat(32),
      assetCount: 2,
      checks: {
        page: 'passed',
        assets: 'passed',
      },
      problemCount: 0,
      problems: [],
      attempts: 1,
      seconds: 4,
      checkedAt: '2026-01-02T03:04:05.000Z',
    });
    assert.deepEqual(previewOf().verification, answer.preview.verification);
    let [call, ...others] = site.liveCalls();
    assert.equal(others.length, 0);
    assert.equal(call.timeout, '900');
    assert.equal(call.env.EXAMPLE_HOST_SECRET, undefined);
    assert.equal(fs.existsSync(call.cwd), false);
  });

  it('tells a pending check from a failed one, claims no success, and repeats only the check', async () => {
    let states = {
      pending: 2,
      failed: 3,
    };
    for (let [state, exitCode] of Object.entries(states)) {
      site.setLive({
        exitCode,
        checks: {
          page: 'passed',
          assets: state,
        },
        problemCount: 1,
        problems: [
          {
            check: 'assets',
            reason: 'images/one.webp: HTTP 404',
          },
        ],
      });
      let answer = await ask();
      assert.equal(answer.ok, false);
      assert.equal(answer.error, `verification_${state}`);
      assert.match(answer.reason, /images\/one\.webp: HTTP 404/);
      assert.equal(answer.verification.state, state);
      assert.equal(answer.verification.checks.assets, state);
      assert.equal(previewOf().state, 'not_confirmed');
      assert.deepEqual(previewOf().verification, answer.verification);
      assert.equal(previewOf().publishedAt, undefined);
      assert.equal(finishNotification(service.getCard('card'), null).notification, undefined);
      assert.equal(answer.reason.includes(site.read('shares.json').shares.at(-1).token), false);
      assert.equal(fs.existsSync(site.liveCalls().at(-1).cwd), false);
    }
    site.setLive({});
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(answer.repeated, true);
    assert.equal(published().length, 1);
    assert.equal(site.liveCalls().length, 3);
  });

  it('confirms nothing without evidence for exactly this change', async () => {
    let answers = [
      { exitCode: 1, stderr: 'Usage: preview <publish|remove>', print: '' },
      { print: 'https://previews.example.com/p/other/card-album/' },
      { print: 'null' },
      { state: 'pending' },
      { exitCode: 2, state: 'verified' },
      { action: 'remove' },
      { slug: 'older' },
      { revision: 'another-version' },
      { checks: {} },
      { checks: { page: 'pending' } },
      { checkedAt: 'today' },
    ];
    for (let live of answers) {
      site.setLive(live);
      let answer = await ask();
      assert.equal(answer.error, 'not_confirmed', JSON.stringify(live));
      assert.match(answer.reason, /on the site branch/);
      assert.equal(previewOf().state, 'not_confirmed');
      assert.equal(previewOf().verification, null);
    }
    site.setLive(answers[0]);
    assert.match((await ask()).reason, /Usage: preview/);
    assert.equal(published().length, 1);
    assert.equal(gitIn(site.checkout, ['worktree', 'list']).split('\n').length, 1);
  });

  it('does not confirm a change the site branch lost, although the same content is live', async () => {
    let before = gitIn(site.bare, ['rev-parse', 'main']);
    start({
      gitWith: async (args, ...rest) => {
        let result = await git(args, ...rest);
        if (args[0] === 'push') {
          let rewritten = gitIn(site.checkout, ['commit-tree', `${args.at(-1).split(':')[0]}^{tree}`, '-p', before, '-m', 'chore: rewrite']);
          gitIn(site.checkout, ['push', '-q', '--force', 'origin', `${rewritten}:refs/heads/main`]);
        }
        return result;
      },
    });
    let answer = await ask();
    assert.equal(answer.error, 'not_confirmed');
    assert.match(answer.reason, /does not hold the change any more/);
    assert.equal(site.liveCalls().length, 0);
  });

  it('does not confirm a change when the branch cannot be fetched after the push', async () => {
    start({
      gitWith: async (args, ...rest) => {
        let result = await git(args, ...rest);
        if (args[0] === 'push') fs.renameSync(site.bare, `${site.bare}.away`);
        return result;
      },
    });
    let answer = await ask();
    fs.renameSync(`${site.bare}.away`, site.bare);
    assert.equal(answer.error, 'not_confirmed');
    assert.equal(previewOf().state, 'not_confirmed');
    start();
    assert.equal((await ask()).repeated, true);
    assert.equal(published().length, 1);
  });

  it('verifies while another publication holds the lock on the remote ref', { timeout: 60_000 }, async () => {
    let { preview } = await ask();
    let request = {
      kind: 'publish',
      slug: preview.slug,
      contentHash: preview.contentHash,
    };
    let locked = path.join(root, 'ref-locked');
    let hook = `#!/bin/sh\n[ "$1" = prepared ] && grep -q refs/remotes/origin/main && touch '${locked}' && sleep 2\nexit 0\n`;
    fs.writeFileSync(path.join(site.checkout, '.git/hooks/reference-transaction'), hook, { mode: 0o755 });
    for (let holder of ['fetch', 'push']) {
      let second;
      let isHeld = false;
      let repository = createSiteRepository({
        git: async (args, ...rest) => {
          let running = git(args, ...rest);
          if (args[0] === holder && !isHeld) {
            isHeld = true;
            while (!fs.existsSync(locked)) await delay(10);
            second = repository.verify(settings, {
              ...request,
              kind: holder === 'push' ? 'remove' : 'publish',
            }, preview.commit).catch(error => error);
          }
          return running;
        },
      });
      if (holder === 'fetch') {
        site.pushOther({ 'docs/note.md': 'note' });
        await repository.verify(settings, request, preview.commit);
      } else {
        await repository.deliver(settings, {
          ...request,
          kind: 'remove',
          card: cardAlias('card'),
          rule: preview.rule,
        }, async () => {});
      }
      assert.equal((await second).state, 'verified', `${holder}: ${(await second).message}`);
      fs.rmSync(locked);
    }
  });

  it('makes one temporary checkout at a time of a site whose repository works with one shared copy', async () => {
    let { preview } = await ask();
    await setCopyLimit(site.checkout, true);
    gitIn(site.checkout, ['worktree', 'add', '-q', '-b', 'agent-portal-shared', path.join(root, 'shared')]);
    let copies = () => gitIn(site.checkout, ['worktree', 'list']).toString().trim().split('\n').length;
    let most = 0;
    let added = 0;
    // The removal begins while the second check runs: before a check it would take the preview away from it.
    let { promise: secondTurn, resolve: startRemoval } = Promise.withResolvers();
    let repository = createSiteRepository({
      git: async (args, ...rest) => {
        let result = await git(args, ...rest);
        if (args[0] === 'worktree' && args[1] === 'add') {
          added += 1;
          most = Math.max(most, copies());
          if (added === 2) startRemoval();
        }
        return result;
      },
    });
    let request = { kind: 'publish', slug: preview.slug, contentHash: preview.contentHash };
    let card = { ...request, card: cardAlias('card'), rule: preview.rule };
    let failing = repository.verify({ ...settings, command: [path.join(root, 'no-command')] }, request, preview.commit);
    let results = await Promise.allSettled([
      failing,
      repository.verify(settings, request, preview.commit),
      secondTurn.then(() => repository.deliver(settings, { ...card, kind: 'remove' }, async () => {})),
    ]);
    assert.deepEqual(results.map(result => result.status), ['rejected', 'fulfilled', 'fulfilled'], JSON.stringify(results));
    assert.deepEqual([added, most, copies()], [3, 3, 2], 'the main checkout, the shared copy and one more');
  });

  // A git that fails before it reaches the site.
  let noFetch = async (args, ...rest) => (args[0] === 'fetch' ? { ok: false, stdout: '', stderr: 'offline' } : git(args, ...rest));
  // A git whose push arrives, but ends without an answer.
  let lostPush = async (args, ...rest) => {
    let result = await git(args, ...rest);
    if (args[0] === 'push') throw new Error('no answer');
    return result;
  };

  it('keeps the result and the error of the work when its checkout cannot be removed', async () => {
    let script = site.show('scripts/preview.mjs').toString();
    let seen = path.join(root, 'checkouts');
    let locking = `${script}
fs.mkdirSync('coverage/locked', { recursive: true });
fs.writeFileSync('coverage/locked/file', '');
fs.chmodSync('coverage/locked', 0o555);
fs.appendFileSync(${JSON.stringify(seen)}, process.cwd() + '\\n');
`;
    let warn = mock.method(console, 'warn', () => {});
    try {
      await ask();
      await ask({ remove: true, permission });
      site.pushOther({ 'scripts/preview.mjs': `${locking}fs.writeFileSync('package.json', '{}');` });
      assert.equal((await ask(album, {})).error, 'foreign_change');
      assert.equal(previewOf().state, 'removed');
      site.pushOther({ 'scripts/preview.mjs': locking });
      let answer = await ask(album, {});
      assert.equal(answer.ok, true, answer.reason);
      assert.equal(previewOf().state, 'published');
      assert.equal(previewOf().verification.action, 'publish');
      let logged = warn.mock.calls.filter(({ arguments: [text] }) => String(text).includes('portal-preview-site-'));
      assert.equal(logged.length, 2);
      assert.equal(fs.readFileSync(seen, 'utf8').trim().split('\n').length, 2);
    } finally {
      mock.restoreAll();
      let left = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : [];
      for (let dir of left) {
        fs.chmodSync(path.join(dir, 'coverage/locked'), 0o755);
        fs.rmSync(path.dirname(dir), { recursive: true, force: true });
      }
    }
  });

  it('counts a removed preview as unconfirmed from the attempt to push it again until a check settles it', async () => {
    await ask();
    await ask({ remove: true, permission });
    let removed = previewOf();
    start({ gitWith: lostPush });
    assert.equal((await ask(album, {})).ok, false);
    assert.equal(previewOf().state, 'not_confirmed', 'the push may have arrived');
    assert.equal(previewOf().verification, null);

    start();
    site.setLive(stillOpen);
    assert.equal((await ask(album, {})).error, 'verification_pending');
    assert.equal(previewOf().state, 'not_confirmed');
    assert.notEqual(previewOf().link, removed.link);
    site.setLive({});
    assert.equal((await ask(album, {})).ok, true);
    assert.equal(published().length, 2);
  });

  it('keeps an unconfirmed preview with its slug when the next request fails before the site', async () => {
    let unsettled = async gitWith => {
      start({ gitWith });
      let answer = await ask();
      assert.equal(answer.ok, false);
      assert.equal(previewOf().state, 'not_confirmed');
      assert.equal((await ask({ ...album, slug: 'other-slug' })).error, 'slug_changed');
    };
    await unsettled(lostPush);
    await unsettled(noFetch);
    site.setLive(stillOpen);
    await unsettled(git);
    let { link, verification } = previewOf();
    assert.ok(link);
    await unsettled(noFetch);
    assert.equal(previewOf().link, link);
    assert.deepEqual(previewOf().verification, verification);

    site.setLive({});
    start();
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(answer.preview.link, link);
    assert.equal(published().length, 1);
  });

  // The first push of the card is refused, then other work takes its slug.
  async function loseSlug() {
    start({
      gitWith: async (args, ...rest) => (args[0] === 'push' ? { ok: false, stdout: '', stderr: 'refused' } : git(args, ...rest)),
    });
    assert.equal((await ask()).error, 'push_failed');
    assert.equal(previewOf().state, 'not_confirmed');
    site.pushOther({ 'apps/card-album/index.html': 'other work' });
    start();
  }

  let otherAlbum = {
    ...album,
    slug: 'other-slug',
  };

  it('frees a card whose slug went to other work before anything of the card reached the site', async () => {
    await loseSlug();
    assert.equal((await ask(otherAlbum)).error, 'slug_changed');
    assert.equal((await ask()).error, 'slug_taken');
    assert.equal(previewOf().state, 'failed');
    let answer = await ask(otherAlbum);
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(previewOf().slug, 'other-slug');
    assert.equal(site.show('apps/card-album/index.html').toString(), 'other work');
  });

  it('frees a card whose first request chose a taken slug and stopped with the host', async () => {
    let lostLink = 'https://previews.example.com/p/lost-token/older/';
    let requests = [
      [{ ...album, slug: 'older' }, orchestrator, null],
      [{ remove: true, permission }, {}, null],
      // The site branch was rewritten and no longer holds the commit that this link came from.
      [{ ...album, slug: 'older' }, orchestrator, lostLink],
    ];
    for (let [preview, context, link] of requests) {
      let card = service.getCard('card');
      stateGraph.merge('workflowCards/card', {
        ...card,
        metadata: {
          ...card.metadata,
          publication: {
            preview: {
              state: 'publishing',
              slug: 'older',
              link,
              reason: null,
              verification: null,
            },
          },
        },
      }, 'test');
      assert.equal((await ask(preview, context)).error, 'slug_taken');
      assert.equal(previewOf().state, 'failed');
    }
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.deepEqual(shownPreview(service.getCard('card')), shownAs(answer.preview.link));
  });

  it('keeps the slug while the site branch cannot be fetched or its history cannot be read', async () => {
    await loseSlug();
    let noHistory = async (args, ...rest) => (args.some(arg => /^--grep=.*Preview: card-album/.test(arg))
      ? { ok: false, stdout: '', stderr: 'unreadable' } : git(args, ...rest));
    for (let gitWith of [noFetch, noHistory]) {
      start({ gitWith });
      assert.equal((await ask()).error, 'site_unavailable');
      assert.equal(previewOf().state, 'not_confirmed');
      assert.equal((await ask(otherAlbum)).error, 'slug_changed');
    }
  });

  it('keeps an unconfirmed preview that reached the site, although other work replaced it later', async () => {
    site.setLive(stillOpen);
    assert.equal((await ask()).error, 'verification_pending');
    let { link, verification } = previewOf();
    let page = 'apps/card-album/index.html';
    let original = site.show(page);
    site.pushOther({ [page]: 'other work' });
    for (let preview of [album, { remove: true, permission }]) {
      let answer = await ask(preview);
      assert.equal(answer.error, 'slug_taken');
      assert.match(answer.reason, /ask the owner/);
      assert.doesNotMatch(answer.reason, /choose another slug/);
      assert.equal(previewOf().state, 'not_confirmed');
      assert.equal(previewOf().link, link);
      assert.deepEqual(previewOf().verification, verification);
      assert.equal((await ask(otherAlbum)).error, 'slug_changed');
    }

    site.setLive({});
    site.pushOther({ [page]: original });
    let refused = await ask();
    assert.equal(refused.error, 'slug_taken', 'a restored folder alone does not name the card');
    let trailer = refused.reason.match(/"(Card: [^"]+)"/)?.[1];
    assert.equal(trailer, `Card: ${cardAlias('card')}`);
    site.pushOther({ [page]: 'other work' });
    site.pushOther({ [page]: original }, trailer);
    let settled = await ask();
    assert.equal(settled.ok, true, settled.reason);
    assert.equal(settled.preview.link, link);
    assert.equal(published().length, 1);
    let removed = await ask({ remove: true, permission });
    assert.equal(removed.ok, true, removed.reason);
    assert.equal(previewOf().state, 'removed');
    assert.equal((await ask(otherAlbum)).ok, true);
  });

  it('keeps an unconfirmed preview when a shallow checkout hides whether it landed', async () => {
    site.setLive(stillOpen);
    assert.equal((await ask()).error, 'verification_pending');
    site.pushOther({ 'apps/card-album/index.html': 'other work' });
    gitIn(site.checkout, ['fetch', '-q', '--depth=1', 'origin', 'main']);
    assert.equal(gitIn(site.checkout, ['log', '--format=%s', 'origin/main']), 'docs: change by someone else');
    assert.equal((await ask()).error, 'slug_taken');
    assert.equal(previewOf().state, 'not_confirmed');
    assert.equal((await ask(otherAlbum)).error, 'slug_changed');
  });

  it('keeps an unconfirmed preview whose commit was squashed, however the message keeps its lines', async () => {
    let before = gitIn(site.bare, ['rev-parse', 'main']);
    site.setLive(stillOpen);
    assert.equal((await ask()).error, 'verification_pending');
    let commit = gitIn(site.bare, ['rev-parse', 'main']);
    let message = gitIn(site.bare, ['log', '-1', '--format=%B', commit]);
    let squashed = {
      'in the middle': `${message}\n\nand more work`,
      indented: `Squashed commit\n\n${message.replace(/^/gm, '    ')}`,
      'without the card': message.replace(/^Card: .*\n/m, ''),
      'before the trailers of another card': `${message}\n\nmore work\n\nCard: other-card\nPreview: other-preview`,
    };
    for (let [form, text] of Object.entries(squashed)) {
      let rewritten = gitIn(site.checkout, ['commit-tree', `${commit}^{tree}`, '-p', before, '-m', text]);
      gitIn(site.checkout, ['push', '-q', '--force', 'origin', `${rewritten}:refs/heads/main`]);
      site.pushOther({ 'apps/card-album/index.html': 'other work' });
      assert.equal((await ask()).error, 'slug_taken', form);
      assert.equal(previewOf().state, 'not_confirmed', form);
      assert.equal((await ask(otherAlbum)).error, 'slug_changed', form);
    }
  });

  // Other work replaces the preview, and the site checkout no longer shows Git the commit of the card.
  let hiding = {
    shallow: () => {
      site.pushOther({ 'apps/card-album/index.html': 'other work' });
      gitIn(site.checkout, ['fetch', '-q', '--depth=1', 'origin', 'main']);
    },
    squashed: () => {
      let commit = gitIn(site.bare, ['rev-parse', 'main']);
      let message = gitIn(site.bare, ['log', '-1', '--format=%B', commit]).replace(/^/gm, '    ');
      let rewritten = gitIn(site.checkout, ['commit-tree', `${commit}^{tree}`, '-p', `${commit}^`, '-m', `Squashed commit\n\n${message}`]);
      gitIn(site.checkout, ['push', '-q', '--force', 'origin', `${rewritten}:refs/heads/main`]);
      site.pushOther({ 'apps/card-album/index.html': 'other work' });
    },
  };
  let trailersOf = reason => [...reason.matchAll(/"((?:Card|Preview|Preview-Content): [^"]+)"/g)].map(([, trailer]) => trailer);

  async function removesForReal() {
    let removed = await ask({ remove: true, permission });
    assert.equal(removed.ok, true, removed.reason);
    assert.equal(previewOf().state, 'removed');
    assert.equal(previewOf().verification.action, 'remove');
    assert.equal(site.read('shares.json').shares.at(-1).revoked, true);
    assert.equal((await ask(otherAlbum)).ok, true);
  }

  for (let [form, hide] of Object.entries(hiding)) {
    it(`checks and removes a restored preview whose commit is hidden: ${form}`, async () => {
      site.setLive(stillOpen);
      assert.equal((await ask()).error, 'verification_pending');
      let original = site.show('apps/card-album/index.html');
      hide();
      let { error, reason } = await ask();
      assert.equal(error, 'slug_taken');
      assert.equal(reason.includes('git fetch --unshallow'), form === 'shallow');
      assert.ok(reason.indexOf('git fetch --unshallow') < reason.indexOf('restore the preview folder'));
      let link = previewOf().link;
      assert.equal(reason.includes(link.split('/').at(-3)), false);
      let trailers = trailersOf(reason);
      assert.deepEqual(trailers.map(trailer => trailer.split(':')[0]), ['Card', 'Preview', 'Preview-Content']);

      site.setLive({});
      site.pushOther({ 'apps/card-album/index.html': original }, trailers.join('\n'));
      let restored = gitIn(site.bare, ['rev-parse', 'main']);
      let answer = await ask();
      assert.equal(answer.ok, true, answer.reason);
      assert.equal(answer.repeated, true);
      assert.equal(answer.preview.link, link);
      assert.equal(gitIn(site.bare, ['rev-parse', 'main']), restored);
      await removesForReal();
    });

    it(`does not call a preview removed that a commit with only the card restored: ${form}`, async () => {
      site.setLive(stillOpen);
      assert.equal((await ask()).error, 'verification_pending');
      let original = site.show('apps/card-album/index.html');
      hide();
      assert.equal((await ask()).error, 'slug_taken');
      site.setLive({});
      site.pushOther({ 'apps/card-album/index.html': original }, `Card: ${cardAlias('card')}`);
      await removesForReal();
    });
  }

  it('says what works when the content that reached the site is not known', async () => {
    assert.equal((await ask()).ok, true);
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    start({ gitWith: lostPush });
    assert.equal((await ask()).ok, false);
    start();
    let original = site.show('apps/card-album/index.html');
    let landed = site.history().match(/^Preview-Content: .+$/m)[0];
    site.pushOther({ 'apps/card-album/index.html': 'other work' });
    assert.equal(trailersOf((await ask()).reason).at(-1), landed, 'the readable history knows the content');
    gitIn(site.checkout, ['fetch', '-q', '--depth=1', 'origin', 'main']);
    let { reason } = await ask();
    let trailers = trailersOf(reason);
    assert.deepEqual(trailers, [`Card: ${cardAlias('card')}`, 'Preview: card-album']);
    assert.match(reason, /can then be removed, but .*check cannot be repeated/);

    site.pushOther({ 'apps/card-album/index.html': original }, trailers.join('\n'));
    assert.equal((await ask()).ok, false);
    assert.equal(previewOf().state, 'not_confirmed');
    await removesForReal();
  });

  it('names only the content of this card and slug in the way out', async () => {
    let content = `Preview-Content: ${(await ask()).preview.contentHash}`;
    site.setLive(stillOpen);
    assert.equal((await ask({ remove: true, permission })).error, 'verification_pending');
    site.pushOther({ 'apps/card-album/index.html': 'other work' });
    assert.equal(trailersOf((await ask({ remove: true, permission })).reason).at(-1), content, 'not the removal');

    site.setLive({});
    let { slug, ...record } = previewOf();
    let card = service.getCard('card');
    stateGraph.merge('workflowCards/card', {
      ...card,
      metadata: {
        ...card.metadata,
        publication: {
          preview: {
            ...record,
            slug,
            state: 'removed',
          },
        },
      },
    }, 'test');
    site.pushOther({ 'apps/other-slug/index.html': 'other work' }, 'Card: other-card\nPreview: other-slug\nPreview-Content: theirs');
    gitIn(site.checkout, ['fetch', '-q', '--depth=1', 'origin', 'main']);
    let { error, reason } = await ask(otherAlbum);
    assert.equal(error, 'slug_taken');
    assert.deepEqual(trailersOf(reason), [`Card: ${cardAlias('card')}`, 'Preview: other-slug']);
  });

  it('calls a preview removed without a check only when the site has no folder of it', async () => {
    start({
      gitWith: async (args, ...rest) => (args[0] === 'push' ? { ok: false, stdout: '', stderr: 'refused' } : git(args, ...rest)),
    });
    assert.equal((await ask()).error, 'push_failed');
    let answer = await ask({ remove: true, permission });
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(previewOf().state, 'removed');
    assert.equal(site.liveCalls().length, 0);
  });

  it('frees a card whose slug another card published', async () => {
    await loseSlug();
    site.pushOther({ 'apps/card-album/index.html': 'published' }, 'Card: other-card\nPreview: card-album');
    assert.equal((await ask()).error, 'slug_taken');
    assert.equal(previewOf().state, 'failed');
  });

  it('hides a share token in every form a path takes', () => {
    for (let token of ['aB3dEf6hIj9k', 'aB3dEf6hIj9k-_x'.repeat(3).slice(0, 43)]) {
      let forms = [
        `dist/p/${token}/card-album`,
        `p/${token}`,
        `dist%2Fp%2F${token}%2Fcard-album`,
        `p%2f${token}`,
        `{"path":"dist\\/p\\/${token}\\/card-album"}`,
        `"https:\\/\\/previews.example.com\\/p\\/${token}\\/card-album"`,
      ];
      for (let text of forms) {
        assert.equal(withoutLinks(text).includes(token), false, text);
        assert.match(withoutLinks(text), /p\/\[share\]/, text);
      }
    }
    assert.equal(withoutLinks('apps/card-album/images/step/one-picture.webp'), 'apps/card-album/images/step/one-picture.webp');
  });

  it('stores no share token that the site command, a changed file or the evidence names', async () => {
    let token = 'aB3dEf6hIj9k';
    let script = site.show('scripts/preview.mjs').toString();
    let leaks = {
      site_command_failed: `console.error('cannot write dist/p/${token}/card-album/one.webp'); process.exit(1);`,
      foreign_change: `fs.mkdirSync('dist/p/${token}', { recursive: true }); fs.writeFileSync('dist/p/${token}/one.webp', '');`,
      verification_failed: '',
    };
    site.setLive({
      exitCode: 3,
      checks: {
        assets: 'failed',
      },
      problems: [
        {
          check: `assets of p/${token}`,
          reason: `/p/${token}/card-album/one.webp: HTTP 404`,
        },
      ],
    });
    for (let [code, end] of Object.entries(leaks)) {
      site.pushOther({ 'scripts/preview.mjs': `${script}\n${end}\n` });
      let answer = await ask();
      assert.equal(answer.error, code);
      assert.match(answer.reason, /one\.webp/);
      assert.equal(JSON.stringify([answer, previewOf()]).includes(token), false, code);
    }
  });

  it('drops only the records of its own lost checkouts', async () => {
    let gone = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim();
    let temp = fs.realpathSync(os.tmpdir());
    let tag = path.basename(root).slice(-6);
    let add = dir => {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      gitIn(site.checkout, ['worktree', 'add', '-q', '--detach', dir, 'origin/main']);
      return dir;
    };
    let foreign = add(path.join(root, 'foreign'));
    fs.writeFileSync(path.join(foreign, 'committed.txt'), 'committed');
    gitIn(foreign, ['add', '-A']);
    gitIn(foreign, ['commit', '-q', '-m', 'chore: unreferenced']);
    let commit = gitIn(foreign, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(foreign, 'staged.txt'), 'staged');
    gitIn(foreign, ['add', '-A']);
    fs.renameSync(foreign, `${foreign}.away`);

    let own = add(path.join(temp, `portal-preview-site-${gone}-${tag}/site`));
    let others = [
      add(path.join(temp, `portal-preview-site-${gone}-${tag}/other`)),
      add(path.join(temp, `portal-preview-site-${process.pid}-${tag}/site`)),
      add(path.join(temp, `portal-preview-site-${tag}/site`)),
      add(path.join(root, `portal-preview-site-${gone}-${tag}/site`)),
    ];
    let present = add(path.join(temp, `portal-preview-site-${gone}-${tag}p/site`));
    try {
      for (let dir of [own, ...others]) fs.rmSync(path.dirname(dir), { recursive: true, force: true });
      let answer = await ask();
      assert.equal(answer.ok, true, answer.reason);
      let listed = gitIn(site.checkout, ['worktree', 'list', '--porcelain']);
      assert.equal(listed.includes(`${own}\n`), false);
      for (let dir of [foreign, present, ...others]) assert.ok(listed.includes(`${fs.realpathSync(path.dirname(path.dirname(dir)))}${dir.slice(path.dirname(path.dirname(dir)).length)}\n`), dir);
      fs.renameSync(`${foreign}.away`, foreign);
      assert.equal(gitIn(foreign, ['rev-parse', 'HEAD']), commit);
      assert.equal(gitIn(foreign, ['diff', '--cached', '--name-only']), 'staged.txt');
      assert.equal(gitIn(foreign, ['show', 'HEAD:committed.txt']), 'committed');
    } finally {
      fs.rmSync(path.dirname(present), { recursive: true, force: true });
    }
  });

  it('leaves no exit listener of a site command that ended', async () => {
    let before = process.listenerCount('exit');
    await ask();
    site.pushOther({ broken: '' });
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    assert.equal((await ask()).error, 'site_command_failed');
    assert.equal(process.listenerCount('exit'), before);
  });

  it('removes the copy of a preview that an ended host left', async () => {
    let gone = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim();
    let left = fs.mkdtempSync(path.join(os.tmpdir(), `portal-preview-${gone}-`));
    let day = new Date(Date.now() - 24 * 3600_000);
    fs.utimesSync(left, day, day);
    try {
      assert.equal((await ask()).ok, true);
      assert.equal(fs.existsSync(left), false);
    } finally {
      fs.rmSync(left, { recursive: true, force: true });
    }
  });

  it('ends the site command with the host and removes the checkout it left', { timeout: 60_000 }, async () => {
    let { preview } = await ask();
    let calls = site.liveCalls().length;
    site.setLive({ hold: preview.slug });
    let request = {
      kind: 'publish',
      slug: preview.slug,
      contentHash: preview.contentHash,
    };
    let host = spawn(process.execPath, ['--input-type=module', '-e', `
      import { createSiteRepository } from ${JSON.stringify(new URL('../../src/node/preview-publication/site-repository.js', import.meta.url).href)};
      process.on('SIGTERM', () => process.exit());
      await createSiteRepository().verify(...${JSON.stringify([settings, request, preview.commit])});
    `], { stdio: 'ignore' });
    while (site.liveCalls().length === calls) await delay(20);
    let { pid, cwd } = site.liveCalls().at(-1);
    let left = path.dirname(cwd);
    let living = fs.mkdtempSync(path.join(os.tmpdir(), `portal-preview-site-${process.pid}-`));
    let day = new Date(Date.now() - 24 * 3600_000);
    try {
      host.kill('SIGTERM');
      await once(host, 'exit');
      while (isProcessAlive(pid)) await delay(20);
      assert.equal(fs.existsSync(left), true);

      site.setLive({});
      assert.equal((await ask()).ok, true);
      assert.equal(fs.existsSync(left), true, 'a young folder may still be in use by a child of the host');
      for (let dir of [left, living]) fs.utimesSync(dir, day, day);
      assert.equal((await ask()).ok, true);
      assert.equal(fs.existsSync(left), false);
      assert.equal(fs.existsSync(living), true);
      assert.equal(gitIn(site.checkout, ['worktree', 'list']).split('\n').length, 1);
    } finally {
      for (let dir of [left, living]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('publishes another card while the live check of the first still runs', { timeout: 60_000 }, async () => {
    let card = service.getCard('card');
    stateGraph.commit([
      {
        op: 'set',
        path: 'workflowCards/second',
        value: {
          ...card,
          id: 'second',
        },
      },
      {
        op: 'set',
        path: 'workflowChecks/second',
        value: {
          ...stateGraph.get('workflowChecks/card'),
          cardId: 'second',
        },
      },
    ], 'test:second');
    start({ waitMs: 1 });
    site.setLive({ hold: 'card-album' });
    let first = await ask();
    while (!site.liveCalls().length) await delay(20);
    assert.equal(previewOf().state, 'pushed');
    let second;
    do {
      second = await service.commitCardForCard({
        cardId: 'second',
        preview: {
          ...album,
          slug: 'second-album',
        },
      }, orchestrator);
    } while (second.inProgress);
    assert.equal(second.ok, true, second.reason);
    assert.equal(previewOf().state, 'pushed', 'the first check is still open');
    assert.equal(first.preview.verification, null);

    site.setLive({});
    let answer = first;
    while (answer.inProgress) answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    do {
      answer = await ask();
    } while (answer.inProgress);
    assert.equal(answer.repeated, true, answer.reason);
    assert.equal(answer.preview.verification.commit, gitIn(site.bare, ['rev-parse', 'main']), 'a repeated check uses the newest site');
  });

  it('answers in time while the site builds and joins the repeated request', async () => {
    start({ waitMs: 1 });
    let first = await ask();
    assert.equal(first.inProgress, true);
    assert.equal((await ask({ remove: true, permission })).error, 'publication_in_progress');
    let answer = first;
    while (answer.inProgress) answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(published().length, 1);

    site.pushOther({ broken: '' });
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    await ask();
    while (previewOf().state === 'publishing') await delay(20);
    assert.equal((await ask()).error, 'site_command_failed', 'a failure nobody waited for is reported, not repeated');
  });
});

// The one-time allowance of a large preview. The hooks imitate the host's rules as the audit recorded them: a count of
// 300 staged files, a 5 MB file limit on commit and push, and a rule no variable lifts. They are not the host's hooks.
describe('one-time commit allowance of a large preview', () => {
  const SLUG = 'bulk-album';
  const LARGE = [
    { rel: 'close-ups/table/table.glb', bytes: 5242881 },
    { rel: 'close-ups/control-unit/control-unit-web.glb', bytes: 5242882 },
    { rel: 'concepts/shared/models/control-unit-web.glb', bytes: 5242883 },
    { rel: 'pages/shared/models/control-unit-web.glb', bytes: 5242884 },
  ];
  const RECORD = Object.freeze({
    slug: SLUG,
    card: 'card',
    sourceRevision: 'rev-1',
    stagedFiles: 505,
    largeFiles: Object.freeze(LARGE.map(item => Object.freeze({ path: `apps/${SLUG}/${item.rel}`, bytes: item.bytes }))),
    task: 'test record',
  });
  const BULK_SCRIPT = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'let [count, flag, large, action, ...rest] = process.argv.slice(2);',
    "let slug = rest.find(item => item.startsWith('--slug=')).slice('--slug='.length);",
    "let dir = path.join('apps', slug);",
    'fs.rmSync(dir, { recursive: true, force: true });',
    "if (action === 'publish') {",
    '  fs.mkdirSync(dir, { recursive: true });',
    '  let total = Number(count);',
    '  for (let index = 0; index < total; index += 1) {',
    "    let name = flag === 'blocked' && index === total - 1 ? 'last.forbidden' : 'file-' + index + '.txt';",
    "    fs.writeFileSync(path.join(dir, name), 'file ' + index + '\\n');",
    '  }',
    '  for (let item of JSON.parse(large)) {',
    '    let target = path.join(dir, item.rel);',
    '    fs.mkdirSync(path.dirname(target), { recursive: true });',
    '    fs.writeFileSync(target, Buffer.alloc(item.bytes, 1));',
    '  }',
    '}',
    "console.log('Checked the site.');",
    "console.log('https://previews.example.com/p/token/' + slug + '/');",
    '',
  ].join('\n');
  let root;
  let site;
  let commitLog;
  let pushLog;
  let failMarker;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-allowance-'));
    site = createSiteFixture(root);
    commitLog = path.join(root, 'commit-env');
    pushLog = path.join(root, 'push-env');
    failMarker = path.join(root, 'fail-push-once');
    site.pushOther({ 'scripts/bulk.mjs': BULK_SCRIPT });
    fs.writeFileSync(path.join(site.checkout, '.git/hooks/pre-commit'), [
      '#!/bin/sh',
      `echo "$ALLOW_LARGE_COMMIT|$ALLOW_LARGE_FILES" >> '${commitLog}'`,
      'n=$(git diff --cached --name-only | wc -l | tr -d " ")',
      'if [ "$n" -gt 300 ] && [ "$ALLOW_LARGE_COMMIT" != "1" ]; then',
      '  echo "Commit rejected: $n staged files, over the limit of 300. Stage explicit paths; if this is intended, commit with ALLOW_LARGE_COMMIT=1." >&2',
      '  exit 1',
      'fi',
      'for f in $(git diff --cached --name-only --diff-filter=AM); do',
      '  size=$(git cat-file -s ":$f")',
      '  if [ "$size" -gt 5242880 ] && [ "$ALLOW_LARGE_FILES" != "1" ]; then',
      '    echo "Commit rejected: $f is over 5 MB; if this is intended, commit with ALLOW_LARGE_FILES=1." >&2',
      '    exit 1',
      '  fi',
      'done',
      'if git diff --cached --name-only | grep -q "[.]forbidden$"; then',
      '  echo "Commit rejected: a staged file is forbidden by policy." >&2',
      '  exit 1',
      'fi',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(site.checkout, '.git/hooks/pre-push'), [
      '#!/bin/sh',
      `echo "$ALLOW_LARGE_FILES" >> '${pushLog}'`,
      `if [ -f '${failMarker}' ]; then`,
      `  rm '${failMarker}'`,
      '  echo "Push rejected: the test refuses this push once." >&2',
      '  exit 1',
      'fi',
      'while read local_ref local_sha remote_ref remote_sha; do',
      '  for f in $(git diff-tree --no-commit-id --name-only -r --diff-filter=AM "$local_sha^" "$local_sha"); do',
      '    size=$(git cat-file -s "$local_sha:$f")',
      '    if [ "$size" -gt 5242880 ] && [ "$ALLOW_LARGE_FILES" != "1" ]; then',
      '      echo "Push rejected: $f is over 5 MB; if this is intended, push with ALLOW_LARGE_FILES=1." >&2',
      '      exit 1',
      '    fi',
      '  done',
      'done',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
  });

  afterEach(() => {
    delete process.env.ALLOW_LARGE_COMMIT;
    delete process.env.ALLOW_LARGE_FILES;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const commandFor = (small, large = LARGE, flag = '-') => ['node', 'scripts/bulk.mjs', String(small), flag, JSON.stringify(large)];
  const repository = (options = {}) => createSiteRepository({ allowance: RECORD, ...options });
  const request = (extra = {}) => ({
    kind: 'publish',
    slug: SLUG,
    contentHash: 'hash-1',
    sourceRevision: 'rev-1',
    card: 'card',
    rule: { document: 'doc', revision: 1 },
    link: null,
    person: false,
    ...extra,
  });
  const deliver = (extra = {}, command = commandFor(501), options = {}, settings = {}) => repository(options)
    .deliver({ ...site.settings, ...settings, command, paths: ['apps/{slug}/'] }, request(extra), async () => {});
  const commitCount = () => Number(gitIn(site.bare, ['rev-list', '--count', 'main']));
  const filesOfLastCommit = () => gitIn(site.bare, ['show', '--name-only', '--format=', 'main'])
    .split('\n')
    .filter(Boolean)
    .length;
  const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\n$/, '').split('\n') : []);

  async function refused(promise, pattern) {
    let error = await promise.then(() => null, caught => caught);
    assert.ok(error, 'a refusal was expected');
    assert.equal(error.code, 'commit_failed', error.message);
    assert.match(error.message, pattern);
  }

  // A removal that landed on the site branch by another route, with the trailers the publisher writes.
  function landRemoval() {
    let clone = fs.mkdtempSync(path.join(root, 'removal-'));
    gitIn(root, ['clone', '-q', site.bare, clone]);
    setIdentity(clone);
    gitIn(clone, ['rm', '-r', '-q', `apps/${SLUG}`]);
    gitIn(clone, ['commit', '-q', '-m', `feat(preview): remove ${SLUG}`, '-m', ['Card: card', `Preview: ${SLUG}`, 'Preview-Content: removed', 'Permission: doc@1'].join('\n')]);
    gitIn(clone, ['push', '-q', 'origin', 'main']);
  }

  it('commits and pushes the audited set once, and both hooks saw the grant', async () => {
    let before = commitCount();
    let result = await deliver();
    assert.ok(result.commit);
    assert.equal(result.repeated, false);
    assert.equal(commitCount(), before + 1);
    assert.equal(filesOfLastCommit(), 505);
    assert.deepEqual(lines(commitLog), ['1|1']);
    assert.deepEqual(lines(pushLog), ['1']);
  });

  it('refuses a repeat after the grant landed, from a fresh repository instance', async () => {
    await deliver();
    landRemoval();
    let before = commitCount();
    await refused(deliver({ person: true }), /over the limit of 300/);
    assert.equal(commitCount(), before);
  });

  it('refuses a fifth large file, a missing one, a changed path and a changed size', async () => {
    let before = commitCount();
    let withFifth = [...LARGE, { rel: 'extra/model.glb', bytes: 5242885 }];
    let missing = LARGE.slice(0, 3);
    let changedPath = LARGE.map((item, index) => (index === 0 ? { ...item, rel: 'close-ups/table/other.glb' } : item));
    let changedSize = LARGE.map((item, index) => (index === 0 ? { ...item, bytes: item.bytes + 1 } : item));
    await refused(deliver({}, commandFor(500, withFifth)), /Commit rejected/);
    await refused(deliver({}, commandFor(501, missing)), /Commit rejected/);
    await refused(deliver({}, commandFor(501, changedPath)), /Commit rejected/);
    await refused(deliver({}, commandFor(501, changedSize)), /Commit rejected/);
    assert.equal(commitCount(), before);
  });

  it('refuses another card, another revision, 504 and 506 files, and no record', async () => {
    let before = commitCount();
    await refused(deliver({ card: 'other' }), /over the limit of 300/);
    await refused(deliver({ sourceRevision: 'rev-2' }), /over the limit of 300/);
    await refused(deliver({}, commandFor(500)), /Commit rejected/);
    await refused(deliver({}, commandFor(502)), /over the limit of 300/);
    await refused(deliver({}, commandFor(501), { allowance: null }), /over the limit of 300/);
    assert.equal(commitCount(), before);
  });

  it('keeps an unrelated hook rule in force while the grant applies', async () => {
    let before = commitCount();
    await refused(deliver({}, commandFor(501, LARGE, 'blocked')), /forbidden by policy/);
    assert.equal(commitCount(), before);
  });

  it('retries a refused push, which lands once, and keeps the grant for it', async () => {
    let before = commitCount();
    fs.writeFileSync(failMarker, '');
    let error = await deliver().then(() => null, caught => caught);
    assert.equal(error?.code, 'push_failed');
    assert.equal(commitCount(), before);
    let result = await deliver();
    assert.equal(result.repeated, false);
    assert.equal(commitCount(), before + 1);
    assert.deepEqual(lines(commitLog), ['1|1', '1|1']);
    assert.deepEqual(lines(pushLog), ['1', '1']);
  });

  it('gives a small preview neither variable, inherited or configured', async () => {
    process.env.ALLOW_LARGE_COMMIT = '1';
    process.env.ALLOW_LARGE_FILES = '1';
    let before = commitCount();
    let result = await deliver({}, commandFor(3, []), {}, { pushEnvironment: { ALLOW_LARGE_FILES: '1' } });
    assert.ok(result.commit);
    assert.equal(commitCount(), before + 1);
    assert.deepEqual(lines(commitLog), ['|']);
    assert.deepEqual(lines(pushLog), ['']);
  });

  it('grants nothing when the history is shallow or unreadable', async () => {
    let before = commitCount();
    let shallow = (args, ...rest) => (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository'
      ? Promise.resolve({ ok: true, code: 0, killed: false, stdout: 'true\n', stderr: '', error: null })
      : git(args, ...rest));
    await refused(deliver({}, commandFor(501), { git: shallow }), /over the limit of 300/);
    let unreadable = (args, ...rest) => (args[0] === 'log' && args.some(item => item.startsWith('--grep=^Source-Revision'))
      ? Promise.resolve({ ok: false, code: 1, killed: false, stdout: '', stderr: 'unreadable', error: new Error('unreadable') })
      : git(args, ...rest));
    let error = await deliver({}, commandFor(501), { git: unreadable }).then(() => null, caught => caught);
    assert.equal(error?.code, 'site_unavailable');
    assert.equal(commitCount(), before);
  });

  it('does not let extra fields of the request grant it', async () => {
    let before = commitCount();
    await refused(deliver({
      card: 'other',
      allowLargeCommit: true,
      allowLargeFiles: true,
      commitAllowance: RECORD,
    }), /over the limit of 300/);
    assert.equal(commitCount(), before);
  });

  it('matches the exact publication, audited revision, file count and large set', () => {
    let match = {
      kind: 'publish',
      slug: COMMIT_ALLOWANCE.slug,
      card: COMMIT_ALLOWANCE.card,
      sourceRevision: COMMIT_ALLOWANCE.sourceRevision,
      stagedFiles: 505,
    };
    assert.equal(grantsAllowance(COMMIT_ALLOWANCE, match), true);
    assert.equal(grantsAllowance(COMMIT_ALLOWANCE, { ...match, stagedFiles: 504 }), false);
    assert.equal(grantsAllowance(COMMIT_ALLOWANCE, { ...match, stagedFiles: 506 }), false);
    assert.equal(grantsAllowance(COMMIT_ALLOWANCE, { ...match, sourceRevision: 'aabc2550d6e' }), false);
    assert.equal(grantsAllowance(COMMIT_ALLOWANCE, { ...match, slug: 'other-slug' }), false);
    assert.equal(grantsAllowance(COMMIT_ALLOWANCE, { ...match, kind: 'remove' }), false);
    assert.equal(grantsAllowance(null, match), false);
    let large = COMMIT_ALLOWANCE.largeFiles.map(item => ({ ...item }));
    assert.equal(grantsLargeFiles(COMMIT_ALLOWANCE, large), true);
    assert.equal(grantsLargeFiles(COMMIT_ALLOWANCE, large.slice(1)), false);
    assert.equal(grantsLargeFiles(COMMIT_ALLOWANCE, [...large, { path: 'apps/photopizza-review-2/x.glb', bytes: 5242881 }]), false);
    assert.equal(grantsLargeFiles(COMMIT_ALLOWANCE, large.map((item, index) => (index === 0 ? { ...item, bytes: item.bytes + 1 } : item))), false);
    assert.equal(grantsLargeFiles(null, large), false);
    assert.equal(Object.isFrozen(COMMIT_ALLOWANCE), true);
  });
});
