import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { git } from '../../src/node/git-command.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';
import { contentHit, snapshotPreview } from '../../src/node/preview-publication/preview-content.js';
import { runCommand } from '../../src/node/preview-publication/run-command.js';
import { createSiteRepository, settingsRefusal } from '../../src/node/preview-publication/site-repository.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { finishNotification } from '../../src/node/tracker-queue/board-report.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createSiteFixture, gitIn, setIdentity } from './support/preview-site-fixture.js';

// The restricted publication of a card's audited preview: the host pushes one preview to the site repository, once,
// and refuses everything the audit did not pass or that is not a preview.
describe('publication of an audited card preview', () => {
  let root;
  let stateGraph;
  let site;
  let settings;
  let worktree;
  let service;
  let orchestrator = { principal: agentPrincipal({ slug: 'orchestrator' }) };
  let album = {
    slug: 'card-album',
    title: 'Card album',
    type: 'album',
    path: 'preview',
  };

  // `gitWith` wraps the host's git, to lose an answer or stop between two steps.
  function start({ gitWith = git, runWith = runCommand, serve = site.serve, waitMs = 60_000 } = {}) {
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
        site: createSiteRepository({ git: gitWith, run: runWith }),
        fetchImpl: serve,
        waitMs,
        liveTimeoutMs: 0,
        livePauseMs: 1,
      },
    });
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
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('publishes an album once and records its link, type, source revision and time', async () => {
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    let preview = previewOf();
    let share = site.read('shares.json').shares.at(-1);
    assert.equal(preview.state, 'published');
    assert.equal(preview.link, `https://previews.example.com/p/${share.token}/card-album/`);
    assert.equal(preview.type, 'album');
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

  it('publishes an interactive build and keeps the link for the next audited revision', async () => {
    let interactive = { ...album, slug: 'card-app', type: 'interactive', path: 'build' };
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
    settings = { ...site.settings, repository: 'https://git.example.com/other/site.git' };
    assert.equal((await ask()).error, 'site_unavailable');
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
    let deploy = await ask({ ...album, type: 'application' });
    assert.equal(deploy.error, 'owner_decision_required');
    assert.match(deploy.next, /needs_human/);
    assert.equal(await refusal({ slug: '../older' }), 'invalid_slug');
    assert.equal(await refusal({ title: '' }), 'invalid_title');
    assert.equal(await refusal({ path: '..' }), 'outside_preview');
    assert.equal(await refusal({ path: '.' }), 'outside_preview');
    assert.equal(await refusal({ path: 'absent' }), 'invalid_path');
    assert.equal(await refusal({}, { 'preview/notes.md': 'text' }), 'invalid_preview');
    assert.equal(await refusal({ type: 'interactive' }), 'invalid_preview');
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

  it('refuses a preview over each limit', async () => {
    let limits = { fileBytes: 100, totalBytes: 100, files: 2 };
    let snapshot = patch => snapshotPreview({
      worktreePath: worktree,
      request: album,
      target: path.join(root, 'target'),
      limits: { ...limits, ...patch },
    });
    assert.equal((await snapshot({})).files.length, 2);
    for (let patch of [{ files: 1 }, { fileBytes: 5 }, { totalBytes: 15 }]) {
      await assert.rejects(snapshot(patch), { code: 'too_large' });
    }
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
    put({ 'preview/three.webp': `${secret}\0` });
    await passAudit();
    let answer = await ask();
    assert.equal(answer.error, 'content_refused');
    assert.match(answer.reason, /three\.webp/);
    assert.equal(answer.reason.includes(secret), false);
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

  it('recognizes a push whose answer was lost, at once or by the next request', async () => {
    let lost = { ok: false, code: 1, killed: true, stdout: '', stderr: '', error: null };
    let pushed = false;
    start({
      gitWith: async (args, ...rest) => {
        if (args[0] === 'fetch' && pushed) return lost;
        let result = await git(args, ...rest);
        if (args[0] !== 'push') return result;
        pushed = true;
        return lost;
      },
    });
    assert.equal((await ask()).error, 'push_unconfirmed');
    assert.equal((await ask({ ...album, slug: 'other-slug' })).error, 'slug_changed');
    start({
      gitWith: async (args, ...rest) => {
        let result = await git(args, ...rest);
        return args[0] === 'push' ? lost : result;
      },
    });
    let answer = await ask();
    assert.equal(answer.repeated, true, answer.reason);
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    assert.equal((await ask()).repeated, false, 'the branch shows that the push landed');
    assert.equal(published().length, 2);
  });

  it('starts again from a main that moved and keeps the other change', async () => {
    let moves = 0;
    start({
      gitWith: async (args, ...rest) => {
        if (args[0] === 'push' && moves === 0) {
          moves += 1;
          site.pushOther({ 'docs/note.md': 'note' });
        }
        return git(args, ...rest);
      },
    });
    let answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.deepEqual(site.commits().slice(0, 2), ['feat(preview): publish card-album', 'docs: change by someone else']);
    assert.equal(site.show('docs/note.md').toString(), 'note');

    start({
      gitWith: async (args, ...rest) => {
        if (args[0] === 'push') site.pushOther({ 'docs/note.md': `note ${moves += 1}` });
        return git(args, ...rest);
      },
    });
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    assert.equal((await ask()).error, 'site_busy');
    assert.equal(published().length, 1);
  });

  it('passes a push hook of the host only with the configured variable, which no site script sees', async () => {
    let seen = path.join(root, 'seen-by-scripts');
    let hook = path.join(site.checkout, '.git/hooks/pre-push');
    fs.writeFileSync(hook, '#!/bin/sh\n[ "$EXAMPLE_CONFIRM_PUSH" = yes ] && exit 0\necho "Push stopped: confirm older-share-token first" >&2\nexit 1\n', { mode: 0o755 });
    let record = `\n;(await import('node:fs')).appendFileSync(${JSON.stringify(seen)}, String(process.env.EXAMPLE_CONFIRM_PUSH) + '\\n');`;
    site.pushOther(Object.fromEntries(['createReviewAlbum', 'check', 'staticDeploy'].map(name =>
      [`scripts/${name}.mjs`, `${site.show(`scripts/${name}.mjs`)}${record}`])));
    let calls = [];
    let moveMain = false;
    start({
      gitWith: async (args, cwd, options) => {
        calls.push([args[0], options?.env]);
        let result = await git(args, cwd, options);
        if (args[0] === 'push' && moveMain) site.pushOther({ 'docs/note.md': 'note' });
        return result;
      },
    });
    let pushes = () => calls.filter(([command]) => command === 'push').length;

    let answer = await ask();
    assert.equal(answer.error, 'push_refused_by_host');
    assert.match(answer.reason, /Push stopped: confirm <share> first/);
    moveMain = true;
    calls = [];
    assert.equal((await ask()).error, 'push_refused_by_host');
    assert.equal(pushes(), 1, 'a hook refusal is not retried as a moved branch');
    assert.equal(published().length, 0);

    moveMain = false;
    calls = [];
    settings = { ...site.settings, pushEnvironment: { EXAMPLE_CONFIRM_PUSH: 'yes' } };
    answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(pushes(), 1);
    assert.deepEqual(calls.filter(([, env]) => env).map(([command]) => command), ['push']);
    assert.deepEqual([...new Set(fs.readFileSync(seen, 'utf8').trim().split('\n'))], ['undefined']);
    assert.equal(process.env.EXAMPLE_CONFIRM_PUSH, undefined);
  });

  it('refuses push variables that change what Git runs or where it pushes', () => {
    let check = pushEnvironment => settingsRefusal({ ...site.settings, pushEnvironment });
    assert.equal(check(undefined), null);
    assert.equal(check({ EXAMPLE_CONFIRM_PUSH: '1' }), null);
    for (let name of [
      'GIT_SSH_COMMAND', 'GIT_DIR', 'PATH', 'HOME', 'NODE_OPTIONS', 'SSH_AUTH_SOCK', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
      'XDG_CONFIG_HOME', 'HTTPS_PROXY', 'lower', '1ST', 'A-B', '',
    ]) assert.equal(check({ [name]: '1' })?.code, 'not_configured', name);
    for (let value of [1, true, null, {}]) assert.equal(check({ EXAMPLE_CONFIRM_PUSH: value })?.code, 'not_configured');
    for (let value of [null, 'A=1', ['A']]) assert.equal(check(value)?.code, 'not_configured');
  });

  it('names the tool this host lacks', async () => {
    assert.equal((await runCommand('no-such-tool-here', [], { cwd: root, timeout: 5000 })).missing, true);
    start({
      runWith: async (command, args, options) => (command === 'npm'
        ? { ok: false, output: '', missing: true } : runCommand(command, args, options)),
    });
    let answer = await ask();
    assert.equal(answer.error, 'tool_missing');
    assert.match(answer.reason, /^npm cannot be found on the PATH/);
  });

  it('never overwrites a preview someone else changed', async () => {
    await ask();
    site.pushOther({ 'apps/card-album/extra.txt': 'by hand' });
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    assert.equal((await ask()).error, 'slug_taken');
  });

  it('refuses a site script that reaches past the preview and a failed site check', async () => {
    site.pushOther({
      'scripts/createReviewAlbum.mjs': `${site.show('scripts/createReviewAlbum.mjs')}\nfs.writeFileSync('package.json', '{}');`,
    });
    assert.equal((await ask()).error, 'foreign_change');
    site.pushOther({
      'scripts/createReviewAlbum.mjs': 'process.exit(1);',
    });
    assert.equal((await ask()).error, 'site_script_failed');
    put({ 'build/index.html': '<!doctype html><head></head>' });
    await passAudit();
    site.pushOther({ broken: '' });
    let answer = await ask({ ...album, type: 'interactive', path: 'build' });
    assert.equal(answer.error, 'site_checks_failed');
    assert.equal(JSON.stringify(answer).includes('older-share-token'), false, 'the reason hides share tokens');
    assert.match(answer.reason, /<share>/);
    assert.equal(published().length, 0);
  });

  it('removes one publication; an agent cannot publish it under a new link', async () => {
    let { link } = (await ask()).preview;
    let removed = await ask({ remove: true });
    assert.equal(removed.ok, true, removed.reason);
    assert.equal(previewOf().state, 'removed');
    assert.equal((await site.serve(link)).status, 404);
    assert.equal(site.read('shares.json').shares[0].revoked, false);
    assert.equal((await ask({ remove: true })).repeated, true);

    assert.equal((await ask()).error, 'owner_decision_required');
    let renewed = await ask(album, {});
    assert.equal(renewed.ok, true, renewed.reason);
    assert.notEqual(renewed.preview.link, link);
  });

  it('reports a link that does not open yet, and settles it on the next request', async () => {
    let status = 503;
    start({
      serve: async address => (address.includes('/p/') && status !== 200 ? new Response('', { status }) : site.serve(address)),
    });
    let answer = await ask();
    assert.equal(answer.error, 'not_confirmed');
    assert.equal(previewOf().state, 'not_confirmed');
    assert.equal(finishNotification(service.getCard('card'), null).notification, undefined);
    assert.equal(answer.reason.includes(site.read('shares.json').shares.at(-1).token), false);
    status = 200;
    assert.equal((await ask()).ok, true);
    assert.equal(published().length, 1);
  });

  it('answers in time while the site builds and joins the repeated request', async () => {
    start({ waitMs: 1 });
    let first = await ask();
    assert.equal(first.inProgress, true);
    assert.equal((await ask({ remove: true })).error, 'publication_in_progress');
    let answer = first;
    while (answer.inProgress) answer = await ask();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(published().length, 1);

    site.pushOther({ broken: '' });
    put({ 'preview/one.webp': 'image one, again\0' });
    await passAudit();
    await ask();
    while (previewOf().state === 'publishing') await delay(20);
    assert.equal((await ask()).error, 'site_checks_failed', 'a failure nobody waited for is reported, not repeated');
  });
});
