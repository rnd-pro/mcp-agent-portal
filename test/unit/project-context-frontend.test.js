import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyProjectAccent } from '../../web/common/project-accent.js';
import { createProjectTreeReader } from '../../web/services/project-tree.js';

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);

function readSource(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

describe('project scoped frontend data loading', () => {
  it('discards late tree replies and never reuses a denied or closed project', async t => {
    let roots = new Map([['a', '/a'], ['b', '/b']]);
    let cleared = [];
    let reader = createProjectTreeReader(id => roots.get(id), id => cleared.push(id));
    let requests = [];
    let answer = version => Response.json({
      treeRevision: version,
      content: [{ text: JSON.stringify({ s: { files: 1 }, L: { A: version } }) }],
    });
    let pending = Promise.withResolvers();
    let next = () => pending.promise;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      requests.push(JSON.parse(options.body).treeRevision);
      return next();
    });
    let first = reader.read('a', '/a');
    next = () => answer('b');
    await reader.read('b', '/b');
    next = () => answer('new');
    let [tree, duplicate] = await Promise.all([reader.read('a', '/a'), reader.read('a', '/a')]);
    assert.equal(tree, duplicate);
    pending.resolve(answer('late'));
    await assert.rejects(first, { name: 'AbortError' });
    next = () => Response.json({ treeRevision: 'new', unchanged: true });
    assert.equal(await reader.read('a', '/a'), tree);
    assert.deepEqual(requests, ['', '', '', 'new']);
    next = () => Response.json({ error: 'Access expired' }, { status: 403 });
    await assert.rejects(reader.read('a', '/a'), { status: 403 });
    assert.deepEqual(cleared, [undefined]);
    next = () => answer('b');
    await reader.read('b', '/b');
    assert.equal(requests.at(-1), '');
    roots.delete('b');
    reader.reconcile();
    assert.equal(cleared.at(-1), 'b');
    roots.set('b', '/elsewhere');
    await reader.read('b', '/elsewhere');
    assert.equal(requests.at(-1), '');
  });

  it('an aborted compact read ends the waiting imports read without loading the next project', async t => {
    let roots = new Map([['a', '/a'], ['b', '/b']]);
    let reader = createProjectTreeReader(id => roots.get(id), () => {});
    let requests = [];
    t.mock.method(globalThis, 'fetch', (_url, options) => {
      let body = JSON.parse(options.body);
      let request = {
        projectId: body.params.arguments.projectId,
        include: body.params.arguments.include,
        signal: options.signal,
        resolve: null,
        reject: null,
      };
      requests.push(request);
      return new Promise((resolve, reject) => {
        request.resolve = resolve;
        request.reject = reject;
        options.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    });
    let compactA = reader.read('a', '/a');
    let importsA = reader.read('a', '/a', undefined, true);
    reader.cancel();
    let readB = reader.read('b', '/b');
    requests[1].resolve(Response.json({
      treeRevision: 'b1',
      content: [{ text: JSON.stringify({ s: { files: 1 }, L: { B: 'b' } }) }],
    }));

    await assert.rejects(compactA, { name: 'AbortError' });
    await assert.rejects(importsA, { name: 'AbortError' });
    assert.equal((await readB).L.B, 'b');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(request => request.projectId), ['a', 'b']);
    assert.equal(requests[1].signal.aborted, false);
  });

  it('a failed compact read gives the waiting imports read its real error and sends no second request', async t => {
    let roots = new Map([['a', '/a']]);
    let reader = createProjectTreeReader(id => roots.get(id), () => {});
    let requests = [];
    t.mock.method(globalThis, 'fetch', (_url, options) => {
      let body = JSON.parse(options.body);
      return new Promise((resolve, reject) => {
        requests.push({
          include: body.params.arguments.include,
          reject,
        });
      });
    });
    let compactA = reader.read('a', '/a');
    let importsA = reader.read('a', '/a', undefined, true);
    await new Promise(resolve => setImmediate(resolve));
    requests[0].reject(new Error('injected 500'));

    await assert.rejects(compactA, { message: 'injected 500' });
    await assert.rejects(importsA, { message: 'injected 500' });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].include, []);
  });

  it('keeps a compact tree copy across an oversized imports read of the same root only', async t => {
    let roots = new Map([['a', '/a']]);
    let reader = createProjectTreeReader(id => roots.get(id), () => {});
    let requests = [];
    let next;
    let compact = version => Response.json({
      treeRevision: version,
      content: [{ text: JSON.stringify({ s: { files: 1 }, L: { A: version } }) }],
    });
    let oversized = version => Response.json({
      treeRevision: version,
      content: [{ text: JSON.stringify({ s: { files: 1 }, L: { A: version }, I: { pad: 'x'.repeat(600 * 1024) } }) }],
    });
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      let body = JSON.parse(options.body);
      requests.push({ rev: body.treeRevision, include: body.params.arguments.include });
      return next();
    });
    next = () => compact('c1');
    let first = await reader.read('a', '/a');
    next = () => oversized('i1');
    let imports = await reader.read('a', '/a', undefined, true);
    assert.equal(imports.I.pad.length, 600 * 1024);
    next = () => Response.json({ treeRevision: 'c1', unchanged: true });
    assert.equal(await reader.read('a', '/a'), first);
    assert.deepEqual(requests.at(-1), { rev: 'c1', include: [] });
    next = () => compact('c2');
    let changed = await reader.read('a', '/a');
    assert.equal(changed.L.A, 'c2');
    roots.set('a', '/other');
    next = () => compact('o1');
    await reader.read('a', '/other');
    assert.deepEqual(requests.at(-1), { rev: '', include: [] });
    roots.set('a', '/a');
    next = () => Response.json({ treeRevision: 'c2', unchanged: true });
    await assert.rejects(reader.read('a', '/a'), { message: 'Missing project tree' });
    assert.deepEqual(requests.at(-1), { rev: '', include: [] });
  });

  it('a failed imports read keeps the loaded compact tree and can be repeated', async t => {
    let cleared = [];
    let reader = createProjectTreeReader(() => '/a', id => cleared.push(id));
    let next;
    let requests = [];
    let answer = (version, imports) => Response.json({
      treeRevision: version,
      content: [{ text: JSON.stringify({ s: { files: 1 }, L: { A: version }, ...imports }) }],
    });
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      requests.push(JSON.parse(options.body).treeRevision);
      return next();
    });
    next = () => answer('c1');
    let compact = await reader.read('a', '/a');
    for (let [failure, message] of [
      [() => Response.json({ error: 'injected 500' }, { status: 500 }), 'injected 500'],
      [() => Response.json({ isError: true, content: [{ text: 'injected tool error' }] }), 'injected tool error'],
    ]) {
      next = failure;
      await assert.rejects(reader.read('a', '/a', undefined, true), { message });
      assert.deepEqual(cleared, []);
      next = () => Response.json({ treeRevision: 'c1', unchanged: true });
      assert.equal(await reader.read('a', '/a'), compact);
      assert.equal(requests.at(-1), 'c1');
    }
    next = () => answer('i1', { I: { 'a.js': ['./b.js'] } });
    assert.deepEqual((await reader.read('a', '/a', undefined, true)).I, { 'a.js': ['./b.js'] });

    next = () => Response.json({ error: 'injected 500' }, { status: 500 });
    await assert.rejects(reader.read('a', '/a'), { message: 'injected 500' });
    assert.deepEqual(cleared, ['a']);
  });

  it('a denied imports read still clears every tree', async t => {
    let cleared = [];
    let reader = createProjectTreeReader(() => '/a', id => cleared.push(id));
    let next = () => Response.json({
      treeRevision: 'c1',
      content: [{ text: JSON.stringify({ s: { files: 1 }, L: { A: 'a' } }) }],
    });
    t.mock.method(globalThis, 'fetch', async () => next());
    await reader.read('a', '/a');
    next = () => Response.json({ error: 'Access expired' }, { status: 403 });
    await assert.rejects(reader.read('a', '/a', undefined, true), { status: 403 });
    assert.deepEqual(cleared, [undefined]);
  });

  it('passes active project id through skeleton and file API calls', () => {
    let app = readSource('web/app.js');
    let router = readSource('web/workspace-router.js');
    let source = readSource('web/explorer-context.js');

    assert.match(source, /function getProjectScopedPathArgs\(params = \{\}\)/);
    assert.match(source, /let projectId = getApiProjectId\(params\);/);
    assert.match(source, /path: resolveProjectPath\(params\.path, projectId\)/);
    assert.match(source, /'\/api\/skeleton': \{\n\s+name: 'get_skeleton',\n\s+args: p => \(\{\n\s+\.\.\.getProjectScopedPathArgs\(p\),\n\s+\.\.\.\(p\.imports === true \? \{ include: \['imports'\] \} : \{\}\),\n\s+\}\),\n\s+\},/);
    assert.match(source, /'\/api\/file': \{ name: 'compact', args: p => \(\{ action: 'compact_file', \.\.\.getProjectScopedPathArgs\(p\), beautify: true \}\) \}/);
    assert.match(source, /'\/api\/docs': \{ name: 'docs', args: p => \(\{ action: 'get', path: resolveProjectPath\('\.', getApiProjectId\(p\)\) \|\| '\.', file: p\.file \|\| p\.path, projectId: getApiProjectId\(p\) \}\) \}/);
    assert.match(router, /api\('\/api\/skeleton', \{ projectId \}, \{ signal: controller\.signal \}\)/);
    assert.match(router, /if \(skeletonController !== controller \|\| _currentProjectId !== projectId\) return;/);
    assert.match(router, /state\.skeletonProjectId === projectId && skeletonMatchesProject\(state\.skeleton, projectId\)/);
    assert.match(source, /function skeletonMatchesProject\(skeleton, projectId\)/);
    assert.match(source, /function getActiveRouteProjectId\(\)/);
    assert.match(source, /requiresPublicSource = String\(project\?\.path \|\| ''\)\.includes\('\/workspace\/public-projects\/'\)/);
    assert.match(source, /location\.pathname\.includes\('\/demos\/agent-portal-vr\/'\) && Boolean\(projectId\)/);
    assert.match(source, /if \(!sourceProjectId\) return !requiresPublicSource;/);
    assert.match(router, /if \(!skeletonMatchesProject\(sk, projectId\)\) return;/);
    assert.match(source, /routeProjectId \|\| dashState\.activeProjectId \|\| null/);
    assert.match(router, /emit\('file-selected', \{ path: subPath, line, projectId, fromRoute: true \}\)/);
    assert.match(app, /new URL\(path, baseUrl\)/);
    assert.ok(app.includes("String(e.prefix || '').replace(/^\\/+/, '')"));
  });

  it('keeps explorer document loads scoped to the route project', () => {
    let codeViewerSource = readSource('web/panels/CodeViewer/CodeViewer.js');
    let ctxPanelSource = readSource('web/panels/CtxPanel/CtxPanel.js');
    let localeSource = readSource('web/common/portal-locales.js');

    assert.match(codeViewerSource, /_fileRequests = createLatest\(\);/);
    assert.match(codeViewerSource, /let projectId = event\.detail\.projectId \|\| getActiveRouteProjectId\(\);\s+if \(!panelShowsProject\(this, projectId\)\) return;\s+this\._openLocation\(event\.detail\.path, projectId, event\.detail\.line, event\.detail\.symbol,/);
    assert.match(codeViewerSource, /api\('\/api\/file', \{ path, projectId \}, \{ signal \}\)/);
    assert.match(codeViewerSource, /loadInto\(this\.ref\.region, this\._fileRequests, fileScope\(projectId, path\)/);
    assert.match(codeViewerSource, /resolveProjectPath\(path, projectId\)/);

    assert.match(ctxPanelSource, /import \{ getSourceLanguage \} from 'symbiote-ui\/ui\/display';/);
    assert.match(ctxPanelSource, /_docRequests = createLatest\(\);/);
    assert.match(ctxPanelSource, /let projectId = detail\.projectId \|\| getActiveRouteProjectId\(\);/);
    assert.match(ctxPanelSource, /getSourceLanguage\(file\) === 'md'/);
    assert.match(ctxPanelSource, /api\('\/api\/docs', \{ file, projectId \}, \{ signal \}\)/);
    assert.match(ctxPanelSource, /loadInto\(this\.ref\.region, this\._docRequests, docScope\(projectId, file\)/);
    assert.match(ctxPanelSource, /tPortal\('text\.markdownShownInViewer'\)/);
    assert.match(localeSource, /'portal\.text\.markdownShownInViewer'/);
  });

  // Stage 1 S04/S07/S08: a failed skeleton left "Loading files..." forever and a failed file showed "// Error" as code.
  it('shows a failed skeleton or file load with Retry instead of a stuck or misleading state', () => {
    let app = readSource('web/workspace-router.js');
    let fileTree = readSource('web/panels/FileTree/FileTree.js');
    let fileTreeTemplate = readSource('web/panels/FileTree/FileTree.tpl.js');
    let codeViewer = readSource('web/panels/CodeViewer/CodeViewer.js');
    let codeViewerTemplate = readSource('web/panels/CodeViewer/CodeViewer.tpl.js');
    let quickOpen = readSource('web/components/QuickOpen/QuickOpen.js');

    assert.match(app, /emit\('skeleton-failed', \{ projectId: projectId \|\| null, error \}\);/);
    // No monitor push may hand a skeleton to whichever project is active.
    assert.equal(app.includes('s("skeleton"'), false);
    assert.equal(app.includes('}).catch(() => {}).finally(() => {'), false);

    // The tree panel ref must stay the file tree's own: without process-inner-html="false" the region owns it.
    assert.match(fileTreeTemplate, /<sn-async-state ref="region" process-inner-html="false" state="loading">\s*<sn-tree-panel\s+ref="panel"/);
    assert.match(fileTree, /events\.addEventListener\('skeleton-failed'/);
    assert.match(fileTree, /region\.setAttribute\('state', this\._treeItems\.length \? 'ready' : 'failed'\);/);
    assert.match(fileTree, /addEventListener\('async-state-retry', \(\) => this\._fetchSkeleton\(\)\)/);

    assert.match(codeViewerTemplate, /<sn-async-state ref="region">\s*<source-viewer/);
    assert.equal(codeViewer.includes('showError('), false);
    assert.match(codeViewer, /tPortal\('explorer\.fileFailed', \{ path \}\)/);
    assert.match(codeViewer, /addEventListener\('async-state-retry'/);

    assert.match(quickOpen, /this\.setAttribute\('loading-text', tPortal\('text\.loadingFiles'\)\);/);
    assert.match(quickOpen, /this\.setFiles\(\[\]\);\n\s+this\.setLoading\(true\);/);
  });

  it('prevents panel self-fetches from accepting stale project skeletons', () => {
    let fileTreeSource = readSource('web/panels/FileTree/FileTree.js');
    let graphSource = readSource('web/panels/dep-graph.js');

    assert.match(fileTreeSource, /api\('\/api\/skeleton', \{ projectId \}, \{ signal \}\)/);
    assert.match(fileTreeSource, /getActiveRouteProjectId\(\) !== projectId/);
    // A tree mounted by a switch must not take the previous project's skeleton (beta's tree showed alpha's files).
    assert.match(fileTreeSource, /queueMicrotask\(\(\) => \{\s+let projectId = getActiveRouteProjectId\(\);/);
    assert.match(fileTreeSource, /state\.skeletonProjectId === projectId\s+&& skeletonMatchesProject\(state\.skeleton, projectId\)/);
    assert.match(fileTreeSource, /if \(!panelShowsProject\(this, projectId\)\) return;/);
    assert.match(fileTreeSource, /customElements\.whenDefined\('sn-tree-panel'\)/);
    assert.match(fileTreeSource, /customElements\.whenDefined\('sn-tree-view'\)/);
    assert.match(fileTreeSource, /setTreeItems\(this, this\._treeItems, this\.\$\.filterText\)/);
    assert.match(fileTreeSource, /this\.querySelector\('sn-tree-panel'\)/);
    assert.match(fileTreeSource, /panel\.setItems\(this\._treeItems\)/);
    assert.match(fileTreeSource, /!panelShowsProject\(this, projectId\) \|\| !skeletonMatchesProject\(event\.detail, projectId\)/);
    assert.match(fileTreeSource, /skeletonMatchesProject\(skeleton, projectId\)/);
    let graphLoadSource = readSource('web/panels/dep-graph-load.js');
    assert.match(graphLoadSource, /api\('\/api\/skeleton', \{ projectId, imports: true \}, \{ signal: ticket\.signal \}\)/);
    assert.match(graphLoadSource, /if \(!ticket\.isCurrent\(\) \|\| this\.projectId\(\) !== projectId\) return;/);
    assert.match(graphLoadSource, /if \(!skeletonMatchesProject\(skeleton, projectId\)\) return;/);
    assert.match(graphLoadSource, /state\.skeletonProjectId === projectId\s+&& skeletonMatchesProject\(state\.skeleton, projectId\)/);
    assert.match(graphSource, /queueMicrotask\(\(\) => \{\s+let projectId = this\._load\.projectId\(\);\s+if \(!this\._load\.loadedSkeleton\(projectId\)\) this\._load\.waitForSkeleton\(projectId\);/);
    assert.match(graphSource, /dashEvents\.addEventListener\('active-project-changed', this\._onActiveProjectChanged\)/);
    assert.match(graphSource, /!panelShowsProject\(this, projectId\) \|\| !skeletonMatchesProject\(e\.detail, projectId\)/);
  });

  it('keeps the final project directory visible in the topbar path', () => {
    let appSource = readSource('web/workspace-router.js');
    let styleSource = readSource('web/style.css');

    assert.match(appSource, /formatProjectPathForTopbar\(proj\.path\)/);
    assert.match(appSource, /parts\.slice\(-3\)\.join\('\/'\)/);
    assert.match(styleSource, /#active-project-path\s*\{[\s\S]*text-overflow: ellipsis;/);
  });

  it('keeps the composer hover accent local and restores inheritance when a color is cleared', () => {
    let values = new Map();
    let writes = 0;
    let style = {
      getPropertyValue: key => values.get(key) ?? '',
      setProperty(key, value) {
        writes++;
        values.set(key, value);
      },
      removeProperty: key => values.delete(key),
    };
    let workspace = { style };
    applyProjectAccent(workspace, 'coral');
    assert.equal(values.get('--project-accent'), 'coral');
    assert.equal(values.get('--sn-composer-send-hover-bg'), 'coral');
    applyProjectAccent(workspace, 'coral');
    assert.equal(writes, 2);
    applyProjectAccent(workspace, null);
    assert.equal(values.size, 0);
  });

  it('restores the selected project tab workspace route instead of forcing chat', () => {
    let projectTabsSource = readSource('web/components/ProjectTabs/ProjectTabs.js');

    assert.match(projectTabsSource, /function rememberCurrentWorkspaceRoute\(\)/);
    assert.match(projectTabsSource, /function activateWorkspaceRoute\(workspaceId\)/);
    assert.match(projectTabsSource, /rememberWorkspaceRoute\(location\.hash\);/);
    assert.match(projectTabsSource, /workspaceRouteFor\(workspaceId \|\| GLOBAL_WORKSPACE_ID, location\.hash\)/);
    assert.match(projectTabsSource, /navigate\('explorer', '', \{ project: workspaceId \}\);/);
    assert.match(projectTabsSource, /activateWorkspaceRoute\(id\);/);
    assert.match(projectTabsSource, /activateWorkspaceRoute\(data\.id\);/);
    assert.equal(projectTabsSource.includes("navigate('agent-chat', '', { project: id, chat: null })"), false);
    assert.equal(projectTabsSource.includes("navigate('agent-chat', '', { project: data.id, chat: null })"), false);
  });

  it('mounts isolated workspace layouts for project tabs instead of one global shell layout', () => {
    let indexSource = readSource('web/index.html') + readSource('web/shell/app-shell.tpl.js');
    let demoIndexSource = readSource('demo/index.html');
    let demoBuildSource = readSource('demo/build.js');
    let appSource = readSource('web/app.js');
    let routerSource = readSource('web/workspace-router.js');

    assert.match(indexSource, /<div id="main-layout" class="app-workspace" data-workspace-host><\/div>/, 'the shell must mount the workspace host');
    for (let [name, source] of [
      ['web/index.html', indexSource],
      ['demo/index.html', demoIndexSource],
      ['demo/build.js', demoBuildSource],
    ]) {
      assert.match(source, /<app-shell class="app-shell"><\/app-shell>/, `${name} must mount the application shell`);
      assert.equal(source.includes('id="app-sidebar"'), false, `${name} must not mount a global sidebar`);
      assert.equal(source.includes('id="app-layout"'), false, `${name} must not mount a global panel layout`);
    }
    assert.match(appSource, /import ['"]\.\/components\/PgWorkspace\/PgWorkspace\.js['"];/);
    assert.match(routerSource, /function ensureWorkspace\(projectId\)/);
    assert.match(routerSource, /document\.createElement\('pg-workspace'\)/);
    assert.match(routerSource, /workspace\.setAttribute\('project-id', workspaceId\);/);
    assert.match(routerSource, /host\.querySelectorAll\('pg-workspace'\)/);
    assert.match(routerSource, /if \(workspace\.\$\.active === active\) return;/);
    assert.match(routerSource, /workspace\.isConnected && workspace\.\$ && workspace\.\$\.active !== active/);
    assert.match(routerSource, /workspace\.\$\.active = active;/);
    assert.match(routerSource, /activateWorkspace\(projectId\);/);
    assert.match(appSource, /refreshActiveWorkspace\(projectId\);/);
    for (let source of [appSource, routerSource]) {
      assert.equal(source.includes("document.getElementById('app-layout')"), false);
      assert.equal(source.includes("document.getElementById('app-sidebar')"), false);
      assert.equal(source.includes('Legacy single-layout fallback'), false);
      assert.equal(source.includes('_currentSection'), false);
      assert.equal(source.includes('waitForElementApi'), false);
      assert.equal(source.includes('getSectionsForScope'), false);
    }
  });

  it('declares a runtime base path before API calls are patched', () => {
    let indexSource = readSource('web/index.html');
    let appSource = readSource('web/app.js');

    assert.match(indexSource, /<base href="\$\{basePath \|\| '\/'\}">/);
    assert.ok(indexSource.indexOf('<base href=') < indexSource.indexOf('<script type="importmap">'));
    assert.match(indexSource, /src="app\.js\?v=workspace-router-theme-widget-agent-groups-overlay-tool-card-agent-process-v14"/);
    assert.match(appSource, /import ['"]\.\/common\/base-path\.js['"];/);
  });

  it('keeps Settings focused on current provider auth and model configuration', () => {
    let templateSource = readSource('web/panels/SettingsPanel/SettingsPanel.tpl.js');
    let source = readSource('web/panels/SettingsPanel/SettingsPanel.js');
    let cssSource = readSource('web/panels/SettingsPanel/SettingsPanel.css.js');
    let localeSource = readSource('web/common/portal-locales.js');
    let buttonCssSource = readSource('node_modules/symbiote-ui/control/Button/Button.css.js');
    let themeSource = readSource('node_modules/symbiote-ui/themes/cascade-theme.js');

    assert.ok(templateSource.includes('Provider Models'));
    assert.ok(source.includes('claudeCodeModels'));
    assert.ok(source.includes('claudeCodeNotLoggedIn'));
    assert.ok(source.includes('claudeCodeLoginAction'));
    assert.ok(source.includes('/api/settings/provider-auth/claude/login'));
    assert.ok(source.includes('/api/settings/provider-auth'));
    assert.ok(source.includes('createPanelPolling('));
    assert.ok(source.includes('run: () => this._refreshProviderAuth({ notify: true })'));
    assert.ok(source.includes('claudeCodeLoginComplete'));
    assert.ok(cssSource.includes('pm-auth-action'));
    assert.match(cssSource, /\.pm-auth-action\s*\{\s*margin-left: auto;\s*\}/);
    assert.ok(buttonCssSource.includes('sn-button[variant="primary"]'));
    assert.ok(buttonCssSource.includes('background: var(--sn-button-primary-bg);'));
    assert.ok(themeSource.includes("'--sn-button-primary-bg': 'var(--sn-sys-accent)'"));
    assert.doesNotMatch(cssSource, /\.pm-auth-action\s*\{[^}]*\b(background|color|border-color)\s*:/s);
    assert.equal(templateSource.includes('Anthropic Gateway'), false);
    assert.equal(templateSource.includes('gateway'), false);
    assert.equal(source.includes('DEFAULT_GATEWAY'), false);
    assert.equal(source.includes('anthropicGateway'), false);
    assert.equal(source.includes('/anthropic/'), false);
    assert.equal(cssSource.includes('pg-gateway'), false);
    assert.equal(localeSource.includes('gatewayModels'), false);
  });

  it('clears legacy layout cache through the safe cache helper during startup', () => {
    let appSource = readSource('web/app.js');
    let uiStateSource = readSource('web/common/ui-state.js');

    assert.match(appSource, /import \{ frameOrTimeout \} from ['"]\.\/common\/frame\.js['"];/);
    assert.match(appSource, /registerGlobalParam\('project'\);\n  routeInitialHash\(\);\n\n  frameOrTimeout\(async \(\) => \{/);
    assert.equal(appSource.includes('requestAnimationFrame(async () => {'), false);
    assert.match(appSource, /import \{ persistLayout, readUiValue, writeStringCache \} from ['"]\.\/common\/ui-state\.js['"];/);
    assert.match(appSource, /writeStringCache\(['"]pg-explorer-layout['"], null\);/);
    assert.match(appSource, /writeStringCache\(['"]pg-layout-v2['"], null\);/);
    assert.match(appSource, /writeStringCache\(['"]pg-layout-v3['"], null\);/);
    assert.equal(appSource.includes('localStorage.removeItem'), false);
    assert.match(uiStateSource, /readJsonCache as readJsonCacheSource/);
    assert.match(uiStateSource, /export function readJsonCache\(key\)[\s\S]*catch \{[\s\S]*return undefined;/);
    assert.match(uiStateSource, /export function writeStringCache\(key, value\)[\s\S]*catch \{\}/);
  });

  it('sends the first project tool call only after the project list gave its root', () => {
    let source = readSource('web/app.js');
    let context = readSource('web/explorer-context.js');
    let api = context.slice(context.indexOf('export async function api('));

    assert.match(api, /if \(requestProjectId && !getProjectRoot\(requestProjectId\)\) await whenProjectRegistrySettled\(\);\n  let projectRoot = resolveProjectPath/);
    // The instance list loads beside the boot; its failure never stops the registry from settling.
    assert.equal(source.includes('fetchProjects'), false);
    assert.match(source, /\n    instanceList\.start\(\(list\) => \{/);
    assert.match(source, /dashState\.projectHistory = histRes\.projects \|\| \[\];[\s\S]*\} catch \{\}\n    settleProjectRegistry\(\);/);
  });

  // Panels get the server's error text, cancellation and timeouts from the shared HTTP helpers.
  it('sends project graph reads through the shared MCP and HTTP helpers', () => {
    let source = readSource('web/explorer-context.js');
    let api = source.slice(source.indexOf('export async function api('));

    assert.match(api, /^export async function api\(endpoint, params = \{\}, options = \{\}\)/);
    assert.match(api, /if \(tool\) \{/);
    assert.match(api, /let answer = await mcpCall\(serverName, tool\.name, tool\.args\(params\), options\);/);
    assert.match(api, /return getJson\(`\$\{endpoint\}\$\{qs \? '\?' \+ qs : ''\}`, options\);/);
    assert.equal(api.includes('fetch('), false);
    assert.equal(api.includes('API error'), false);
  });
});
