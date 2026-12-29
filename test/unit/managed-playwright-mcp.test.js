import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ELIGIBLE_PLAYWRIGHT_ROLES,
  MANAGED_PLAYWRIGHT_SERVER,
  MANAGED_PLAYWRIGHT_TOOLS,
  createManagedPlaywrightMcp,
  managedPlaywrightRoleRefusal,
} from '../../src/node/server/managed-playwright-mcp.js';
import {
  _callerTools,
  _routeToolCall,
} from '../../src/node/server/web-server.js';
import { browserToolRefusal } from '../../src/node/server/browser-tool-policy.js';

function createFakeProxy(managedPlaywrightMcp, childTools = []) {
  let childCalls = [];
  return {
    servers: new Map([
      ['project-graph', { name: 'project-graph', status: 'connected' }],
    ]),
    managedPlaywrightMcp,
    childCalls,
    async requestFromChild(serverName, method, params) {
      childCalls.push({ serverName, method, params });
      if (method === 'tools/list') return { tools: childTools };
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, serverName, toolName: params?.name }),
          },
        ],
      };
    },
    getHealthStatus() {
      return { 'project-graph': 'connected' };
    },
  };
}

function createFakeRuntime({
  launchError = null,
  launchHandler = null,
  gotoError = null,
  gotoHandler = null,
  textHandler = null,
  contextError = null,
  closeError = null,
  pageTitle = 'Example Page',
  selectorText = 'Hello World',
} = {}) {
  let launchCalls = [];
  let contextCalls = [];
  let gotoCalls = [];
  let textCalls = [];
  let closedSessions = 0;
  let closedContexts = 0;
  let persistentCalls = 0;

  let resolveRuntime = () => ({
    async launch(options, context) {
      launchCalls.push({ options, context });
      if (launchHandler) return launchHandler(options, context);
      if (launchError) throw launchError;
      let currentUrl = 'about:blank';
      let resolveClosed;
      let closed = new Promise(resolve => {
        resolveClosed = resolve;
      });
      let page = {
        async goto(url, gotoOptions) {
          gotoCalls.push({ url, options: gotoOptions });
          if (gotoHandler) return gotoHandler(url, gotoOptions);
          if (gotoError) throw gotoError;
          currentUrl = url;
        },
        async title() {
          return pageTitle;
        },
        url() {
          return currentUrl;
        },
        locator(selector) {
          return {
            first() {
              return {
                async textContent(textOptions) {
                  textCalls.push({ selector, options: textOptions });
                  if (textHandler) return textHandler(selector, textOptions);
                  return selectorText;
                },
              };
            },
          };
        },
      };
      let browserContext = {
        async newPage() {
          return page;
        },
        async close() {
          closedContexts += 1;
        },
      };
      return {
        closed,
        touch() {},
        async launchPersistentContext() {
          persistentCalls += 1;
          throw new Error('Personal profiles are forbidden');
        },
        async newContext(ctxOptions) {
          contextCalls.push(ctxOptions);
          if (contextError) throw contextError;
          return browserContext;
        },
        async close() {
          closedSessions += 1;
          resolveClosed();
          if (closeError) throw closeError;
        },
      };
    },
  });

  return {
    resolveRuntime,
    get launchCalls() {
      return launchCalls;
    },
    get contextCalls() {
      return contextCalls;
    },
    get gotoCalls() {
      return gotoCalls;
    },
    get textCalls() {
      return textCalls;
    },
    get closedSessions() {
      return closedSessions;
    },
    get closedContexts() {
      return closedContexts;
    },
    get persistentCalls() {
      return persistentCalls;
    },
  };
}

function healthyStatus() {
  return {
    available: true,
    installed: true,
    enabled: true,
    healthy: true,
    version: '1.52.0',
    reason: null,
  };
}

function eligibleContext(role = 'qa-engineer', taskId = 'task-1') {
  return {
    verifiedSlug: role,
    verifiedTaskId: taskId,
    verifiedScope: { role },
    caller: {
      type: 'agent',
      name: role,
      taskId,
      runId: 'run-1',
    },
  };
}

function parseJsonText(result) {
  return JSON.parse(result.content[0].text);
}

describe('managed-playwright-mcp role-gated discovery and invocation', () => {
  it('allows eligible roles to discover and use managed Playwright directly and via call_tool', async () => {
    let runtime = createFakeRuntime();
    let mcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: runtime.resolveRuntime,
    });
    let proxy = createFakeProxy(mcp, [
      { name: 'get_skeleton', description: 'Inspect code skeleton' },
    ]);

    for (let role of ELIGIBLE_PLAYWRIGHT_ROLES) {
      let context = eligibleContext(role, `task-${role}`);
      let listed = await _callerTools(proxy, context);
      let listedNames = listed.map(tool => tool.name);
      for (let tool of MANAGED_PLAYWRIGHT_TOOLS) {
        assert.ok(listedNames.includes(tool.name), `${role} should see ${tool.name}`);
      }

      let discovered = parseJsonText(await _routeToolCall(proxy, 'discover_tools', {
        server: MANAGED_PLAYWRIGHT_SERVER,
      }, { context }));
      assert.equal(discovered.tools.length, MANAGED_PLAYWRIGHT_TOOLS.length);
      assert.ok(discovered.tools.every(item => item.server === MANAGED_PLAYWRIGHT_SERVER));
    }

    let context = eligibleContext('qa-engineer', 'task-qa');
    let opened = parseJsonText(await _routeToolCall(proxy, 'playwright_open', {
      url: 'http://127.0.0.1:4173/app',
    }, { context, projectRoot: '/tmp/project' }));
    assert.equal(opened.ok, true);
    assert.equal(opened.headless, true);
    assert.equal(opened.visible, false);
    assert.equal(opened.isolated, true);
    assert.equal(opened.sandboxed, true);
    assert.equal(runtime.launchCalls.length, 1);
    assert.deepEqual(runtime.launchCalls[0].options, { headless: true });
    assert.equal(runtime.contextCalls.length, 1);
    assert.equal(runtime.persistentCalls, 0);

    let inspected = parseJsonText(await _routeToolCall(proxy, 'call_tool', {
      name: 'playwright_inspect',
      arguments: { sessionId: opened.sessionId, selector: 'h1' },
    }, { context }));
    assert.equal(inspected.ok, true);
    assert.equal(inspected.title, 'Example Page');
    assert.equal(inspected.text, 'Hello World');

    let closed = parseJsonText(await _routeToolCall(proxy, 'playwright_close', {
      sessionId: opened.sessionId,
    }, { context }));
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, true);
    assert.equal(runtime.closedContexts, 1);
    assert.equal(runtime.closedSessions, 1);
  });

  it('supports explicit visible opt-in and rejects invalid or unsafe launch options without launching', async () => {
    let runtime = createFakeRuntime();
    let mcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: runtime.resolveRuntime,
    });
    let proxy = createFakeProxy(mcp);
    let context = eligibleContext('ui-engineer', 'task-ui');

    let badVisible = await _routeToolCall(proxy, 'playwright_open', {
      url: 'http://127.0.0.1:4173',
      visible: 'yes',
    }, { context });
    assert.equal(badVisible.isError, true);

    let unsafeKeys = [
      'args',
      'chromiumSandbox',
      'executablePath',
      'userDataDir',
      'channel',
      'headless',
    ];
    for (let unsafeKey of unsafeKeys) {
      let refused = await _routeToolCall(proxy, 'playwright_open', {
        url: 'http://127.0.0.1:4173',
        [unsafeKey]: false,
      }, { context });
      assert.equal(refused.isError, true, `${unsafeKey} should be refused`);
    }
    for (let invalidTimeout of [
      -1,
      Number.NaN,
      30_001,
    ]) {
      let invalid = await _routeToolCall(proxy, 'playwright_open', {
        url: 'http://127.0.0.1:4173',
        timeout: invalidTimeout,
      }, { context });
      assert.equal(invalid.isError, true);
      let payload = parseJsonText(invalid);
      assert.equal(payload.refused, true);
      assert.equal(payload.failureCategory, 'validation');
      assert.match(payload.error, /between 0 and 30000/);
    }
    assert.equal(runtime.launchCalls.length, 0);

    let openedZero = parseJsonText(await _routeToolCall(proxy, 'playwright_open', {
      url: 'http://127.0.0.1:4173/zero',
      timeout: 0,
    }, { context }));
    assert.equal(openedZero.ok, true);
    assert.deepEqual(runtime.launchCalls[0].options, {
      headless: true,
      timeout: 0,
    });
    assert.equal(runtime.gotoCalls[0].options.timeout, 0);

    let inspectedZero = parseJsonText(await _routeToolCall(proxy, 'playwright_inspect', {
      sessionId: openedZero.sessionId,
      url: 'http://127.0.0.1:4173/next',
      selector: 'h1',
      timeout: 0,
    }, { context }));
    assert.equal(inspectedZero.ok, true);
    assert.equal(runtime.gotoCalls[1].options.timeout, 0);
    assert.equal(runtime.textCalls[0].options.timeout, 0);

    let opened = parseJsonText(await _routeToolCall(proxy, 'playwright_open', {
      url: 'http://127.0.0.1:4173',
      visible: true,
      timeout: 5000,
    }, { context }));
    assert.equal(opened.ok, true);
    assert.equal(opened.headless, false);
    assert.equal(opened.visible, true);
    assert.deepEqual(runtime.launchCalls[1].options, { headless: false, timeout: 5000 });

    await mcp.closeAll();
  });

  it('hides tools and refuses ineligible, unverified, conflicting, spoofed, and browser-origin callers with zero launches', async () => {
    let runtime = createFakeRuntime();
    let mcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: runtime.resolveRuntime,
    });
    let proxy = createFakeProxy(mcp);

    let allForExistence = await _callerTools(proxy);
    let allNames = allForExistence.map(tool => tool.name);
    for (let tool of MANAGED_PLAYWRIGHT_TOOLS) {
      assert.ok(allNames.includes(tool.name), `undefined context must include ${tool.name}`);
    }

    assert.deepEqual(mcp.visibleTools(undefined), []);
    assert.deepEqual(mcp.visibleTools(undefined, { browserOrigin: true }), []);
    assert.deepEqual(mcp.discoverEntries(undefined), []);
    assert.deepEqual(mcp.discoverEntries(undefined, { browserOrigin: true }), []);

    let anonDiscoverCalls = [
      [{}, {}],
      [{}, { browserOrigin: true }],
      [{ server: MANAGED_PLAYWRIGHT_SERVER }, { browserOrigin: true }],
    ];
    for (let [args, opts] of anonDiscoverCalls) {
      let res = parseJsonText(await _routeToolCall(proxy, 'discover_tools', args, opts));
      assert.ok(!res.tools.some(item => item.name.startsWith('playwright_')));
    }

    let deniedCases = [
      {
        label: 'ineligible role',
        context: eligibleContext('backend-engineer', 'task-be'),
        options: {},
        checkCallerTools: true,
      },
      {
        label: 'missing identity',
        context: { caller: { type: 'unidentified' } },
        options: {},
        checkCallerTools: true,
      },
      {
        label: 'conflicting scope role',
        context: {
          verifiedSlug: 'qa-engineer',
          verifiedTaskId: 'task-conflict',
          verifiedScope: { role: 'backend-engineer' },
        },
        options: {},
        checkCallerTools: true,
      },
      {
        label: 'browser origin even with eligible role',
        context: eligibleContext('qa-engineer', 'task-browser'),
        options: { browserOrigin: true },
        checkCallerTools: false,
      },
    ];

    for (let entry of deniedCases) {
      assert.ok(managedPlaywrightRoleRefusal(entry.context, entry.options), entry.label);
      if (entry.checkCallerTools) {
        let listed = await _callerTools(proxy, entry.context);
        assert.ok(
          !listed.some(tool => tool.name.startsWith('playwright_')),
          `${entry.label} must not see Playwright in tools/list`,
        );
      }
      let discovered = parseJsonText(await _routeToolCall(proxy, 'discover_tools', {
        server: MANAGED_PLAYWRIGHT_SERVER,
      }, { context: entry.context, ...entry.options }));
      assert.equal(discovered.tools.length, 0, `${entry.label} must not discover Playwright`);

      let direct = await _routeToolCall(proxy, 'playwright_open', {
        url: 'http://127.0.0.1:4173',
        role: 'qa-engineer',
      }, { context: entry.context, ...entry.options });
      assert.equal(direct.isError, true, `${entry.label} direct call must be refused`);

      let reentered = await _routeToolCall(proxy, 'call_tool', {
        name: 'playwright_open',
        arguments: { url: 'http://127.0.0.1:4173', agent_slug: 'qa-engineer' },
      }, { context: entry.context, ...entry.options });
      assert.equal(reentered.isError, true, `${entry.label} call_tool must be refused`);
    }

    assert.equal(runtime.launchCalls.length, 0);
  });

  it('hides tools and refuses invocation without launch when plugin is disabled, uninstalled, or unhealthy', async () => {
    let runtime = createFakeRuntime();
    let currentStatus = {
      available: false,
      installed: false,
      enabled: false,
      healthy: false,
      reason: 'Managed Playwright is not installed.',
    };
    let mcp = createManagedPlaywrightMcp({
      getStatus: () => currentStatus,
      resolveRuntime: runtime.resolveRuntime,
    });
    let proxy = createFakeProxy(mcp);
    let context = eligibleContext('qa-engineer', 'task-disabled');

    let states = [
      {
        available: false,
        installed: false,
        enabled: false,
        healthy: false,
        reason: 'Not installed.',
      },
      {
        available: false,
        installed: true,
        enabled: false,
        healthy: true,
        reason: 'Disabled.',
      },
      {
        available: false,
        installed: true,
        enabled: true,
        healthy: false,
        reason: 'Unhealthy.',
      },
    ];
    for (let status of states) {
      currentStatus = status;
      let listed = await _callerTools(proxy, context);
      assert.ok(!listed.some(tool => tool.name.startsWith('playwright_')));
      let discoverCases = [
        [{ server: MANAGED_PLAYWRIGHT_SERVER }, { context }],
        [{}, {}],
        [{}, { browserOrigin: true }],
      ];
      for (let [args, opts] of discoverCases) {
        let res = parseJsonText(await _routeToolCall(proxy, 'discover_tools', args, opts));
        assert.ok(!res.tools.some(item => item.name.startsWith('playwright_')));
      }
      let direct = await _routeToolCall(proxy, 'playwright_open', {
        url: 'http://127.0.0.1:4173',
      }, { context });
      assert.equal(direct.isError, true);
      let reentered = await _routeToolCall(proxy, 'call_tool', {
        name: 'playwright_open',
        arguments: { url: 'http://127.0.0.1:4173' },
      }, { context });
      assert.equal(reentered.isError, true);
    }

    assert.equal(runtime.launchCalls.length, 0);
  });

  it('preserves unrelated tools and browserToolRefusal contract', async () => {
    let runtime = createFakeRuntime();
    let mcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: runtime.resolveRuntime,
    });
    let proxy = createFakeProxy(mcp, [
      { name: 'get_skeleton', description: 'Code skeleton' },
    ]);
    let context = eligibleContext('backend-engineer', 'task-be');

    let result = parseJsonText(await _routeToolCall(proxy, 'get_skeleton', {
      path: 'src',
    }, { context }));
    assert.equal(result.ok, true);
    assert.equal(result.serverName, 'project-graph');
    assert.equal(browserToolRefusal('any-server', 'tools/list', {}), null);
  });

  it('distinguishes infrastructure vs application failures and cleans up once on failure and shutdown', async () => {
    let infraRuntime = createFakeRuntime({
      launchError: new Error('Chromium executable failed to spawn'),
    });
    let infraMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: infraRuntime.resolveRuntime,
    });
    let infraResult = parseJsonText(await infraMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173',
    }, { context: eligibleContext('qa-engineer', 'task-infra') }));
    assert.equal(infraResult.ok, false);
    assert.equal(infraResult.failureCategory, 'infrastructure');
    assert.equal(infraRuntime.launchCalls.length, 1);

    let appRuntime = createFakeRuntime({
      gotoError: new Error('net::ERR_CONNECTION_REFUSED'),
    });
    let appMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: appRuntime.resolveRuntime,
    });
    let appResult = parseJsonText(await appMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173',
    }, { context: eligibleContext('qa-engineer', 'task-app') }));
    assert.equal(appResult.ok, false);
    assert.equal(appResult.failureCategory, 'application');
    assert.equal(appRuntime.launchCalls.length, 1);
    assert.equal(appRuntime.closedContexts, 1);
    assert.equal(appRuntime.closedSessions, 1);

    let shutdownRuntime = createFakeRuntime();
    let shutdownMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: shutdownRuntime.resolveRuntime,
    });
    let context = eligibleContext('qa-engineer', 'task-shutdown');
    let opened = parseJsonText(await shutdownMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173',
    }, { context }));
    assert.equal(opened.ok, true);

    assert.deepEqual(await shutdownMcp.closeAll(), []);
    assert.equal(shutdownRuntime.closedContexts, 1);
    assert.equal(shutdownRuntime.closedSessions, 1);

    assert.deepEqual(await shutdownMcp.closeAll(), []);
    assert.equal(shutdownRuntime.closedSessions, 1);
  });

  it('bounds stalled timeout 0 navigation and selector waits via outer watchdog and cleans up once', async () => {
    let context = eligibleContext('qa-engineer', 'task-watchdog');

    let stalledOpenRuntime = createFakeRuntime({
      gotoHandler: () => new Promise(() => {}),
    });
    let stalledOpenMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: stalledOpenRuntime.resolveRuntime,
      actionWatchdogMs: 25,
    });
    let openResult = parseJsonText(await stalledOpenMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173/hang',
      timeout: 0,
    }, { context }));
    assert.equal(openResult.ok, false);
    assert.equal(openResult.failureCategory, 'application');
    assert.match(openResult.error, /timed out/);
    assert.equal(stalledOpenRuntime.gotoCalls[0].options.timeout, 0);
    assert.equal(stalledOpenRuntime.closedContexts, 1);
    assert.equal(stalledOpenRuntime.closedSessions, 1);

    let gotoCount = 0;
    let stalledInspectGotoRuntime = createFakeRuntime({
      gotoHandler: () => {
        gotoCount += 1;
        if (gotoCount === 1) return Promise.resolve();
        return new Promise(() => {});
      },
    });
    let stalledInspectGotoMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: stalledInspectGotoRuntime.resolveRuntime,
      actionWatchdogMs: 25,
    });
    let openedForGoto = parseJsonText(await stalledInspectGotoMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173/ok',
    }, { context }));
    assert.equal(openedForGoto.ok, true);
    let inspectGotoResult = parseJsonText(await stalledInspectGotoMcp.callTool('playwright_inspect', {
      sessionId: openedForGoto.sessionId,
      url: 'http://127.0.0.1:4173/hang',
      timeout: 0,
    }, { context }));
    assert.equal(inspectGotoResult.ok, false);
    assert.equal(inspectGotoResult.failureCategory, 'application');
    assert.match(inspectGotoResult.error, /timed out/);
    assert.equal(stalledInspectGotoRuntime.closedContexts, 1);
    assert.equal(stalledInspectGotoRuntime.closedSessions, 1);
    let afterGotoClose = parseJsonText(await stalledInspectGotoMcp.callTool('playwright_inspect', {
      sessionId: openedForGoto.sessionId,
    }, { context }));
    assert.equal(afterGotoClose.refused, true);

    let stalledTextRuntime = createFakeRuntime({
      textHandler: () => new Promise(() => {}),
    });
    let stalledTextMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: stalledTextRuntime.resolveRuntime,
      actionWatchdogMs: 25,
    });
    let openedForText = parseJsonText(await stalledTextMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173/ok',
    }, { context }));
    assert.equal(openedForText.ok, true);
    let inspectTextResult = parseJsonText(await stalledTextMcp.callTool('playwright_inspect', {
      sessionId: openedForText.sessionId,
      selector: '.missing',
      timeout: 0,
    }, { context }));
    assert.equal(inspectTextResult.ok, false);
    assert.equal(inspectTextResult.failureCategory, 'application');
    assert.match(inspectTextResult.error, /timed out/);
    assert.equal(stalledTextRuntime.textCalls[0].options.timeout, 0);
    assert.equal(stalledTextRuntime.closedContexts, 1);
    assert.equal(stalledTextRuntime.closedSessions, 1);
  });

  it('cleans up once on caller signal cancellation and when closeAll interrupts an in-flight open', async () => {
    let context = eligibleContext('qa-engineer', 'task-cancel');

    let gotoStarted;
    let gotoEntered = new Promise(resolve => { gotoStarted = resolve; });
    let cancelOpenRuntime = createFakeRuntime({
      gotoHandler: () => {
        gotoStarted();
        return new Promise(() => {});
      },
    });
    let cancelOpenMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: cancelOpenRuntime.resolveRuntime,
      actionWatchdogMs: 5_000,
    });
    let openAbort = new AbortController();
    let pendingOpen = cancelOpenMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173/slow',
      timeout: 0,
    }, {
      context,
      signal: openAbort.signal,
    });
    await gotoEntered;
    openAbort.abort(new Error('caller cancelled open'));
    let cancelledOpen = parseJsonText(await pendingOpen);
    assert.equal(cancelledOpen.ok, false);
    assert.equal(cancelledOpen.failureCategory, 'application');
    assert.match(cancelledOpen.error, /caller cancelled open/);
    assert.equal(cancelOpenRuntime.closedContexts, 1);
    assert.equal(cancelOpenRuntime.closedSessions, 1);

    let textStarted;
    let textEntered = new Promise(resolve => { textStarted = resolve; });
    let cancelInspectRuntime = createFakeRuntime({
      textHandler: () => {
        textStarted();
        return new Promise(() => {});
      },
    });
    let cancelInspectMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: cancelInspectRuntime.resolveRuntime,
      actionWatchdogMs: 5_000,
    });
    let opened = parseJsonText(await cancelInspectMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173/ok',
    }, { context }));
    let inspectAbort = new AbortController();
    let pendingInspect = cancelInspectMcp.callTool('playwright_inspect', {
      sessionId: opened.sessionId,
      selector: '.slow',
      timeout: 0,
    }, {
      context,
      signal: inspectAbort.signal,
    });
    await textEntered;
    inspectAbort.abort(new Error('caller cancelled inspect'));
    let cancelledInspect = parseJsonText(await pendingInspect);
    assert.equal(cancelledInspect.ok, false);
    assert.equal(cancelledInspect.failureCategory, 'application');
    assert.match(cancelledInspect.error, /caller cancelled inspect/);
    assert.equal(cancelInspectRuntime.closedContexts, 1);
    assert.equal(cancelInspectRuntime.closedSessions, 1);

    let inFlightGotoStarted;
    let inFlightGotoEntered = new Promise(resolve => { inFlightGotoStarted = resolve; });
    let closeAllRuntime = createFakeRuntime({
      gotoHandler: () => {
        inFlightGotoStarted();
        return new Promise(() => {});
      },
    });
    let closeAllMcp = createManagedPlaywrightMcp({
      getStatus: healthyStatus,
      resolveRuntime: closeAllRuntime.resolveRuntime,
      actionWatchdogMs: 5_000,
    });
    let inFlightOpen = closeAllMcp.callTool('playwright_open', {
      url: 'http://127.0.0.1:4173/hang',
      timeout: 0,
    }, { context });
    await inFlightGotoEntered;
    assert.deepEqual(await closeAllMcp.closeAll(), []);
    let interruptedOpen = parseJsonText(await inFlightOpen);
    assert.equal(interruptedOpen.ok, false);
    assert.equal(interruptedOpen.failureCategory, 'application');
    assert.equal(closeAllRuntime.closedContexts, 1);
    assert.equal(closeAllRuntime.closedSessions, 1);
  });
});
