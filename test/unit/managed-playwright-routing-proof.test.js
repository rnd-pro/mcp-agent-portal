import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { readContent } from '../../scripts/test-gate/content.js';
import { GateRecords } from '../../scripts/test-gate/records.js';
import { EXIT_CHANGED } from '../../scripts/test-gate/run.js';
import { MANAGED_PLAYWRIGHT_TOOLS } from '../../src/node/server/managed-playwright-mcp.js';
import { _callerTools, _routeToolCall } from '../../src/node/server/web-server.js';
import {
  TEST_GATE_SCRIPT,
  callerContext,
  createIntegratedStack,
  parsePayload,
  provisionIsolatedPlaywright,
  runRegressionChromeProof,
} from './support/managed-playwright-routing-fixture.js';

describe('integrated managed Playwright routing proof (#156)', () => {
  it('enforces allowed and denied access through real leases and blocks non-Playwright tools', async () => {
    let stack = createIntegratedStack();
    try {
      let qa = callerContext('qa-engineer', 'task-qa');
      let names = (await _callerTools(stack.proxy, qa)).map(tool => tool.name);
      for (let tool of MANAGED_PLAYWRIGHT_TOOLS) {
        assert.ok(names.includes(tool.name), `missing ${tool.name}`);
      }
      assert.equal(names.some(name => /browser_x|sar|voice/i.test(name)), false);

      let opened = parsePayload(await _routeToolCall(
        stack.proxy,
        'playwright_open',
        { url: 'http://127.0.0.1:4173/' },
        { context: qa },
      ));
      assert.equal(opened.ok, true);
      assert.equal(stack.state.launches.length, 1);
      assert.equal(stack.state.launches[0].headless, true);
      assert.equal(stack.state.launches[0].chromiumSandbox, true);
      assert.equal(stack.state.launches[0].executablePath, '/managed/playwright/chromium');
      assert.equal('userDataDir' in (stack.state.contexts[0] ?? {}), false);
      assert.equal(Object.keys(stack.operations.read().operations).length, 1);
      assert.equal(stack.heldLocks.size, 1);

      let inspected = parsePayload(await _routeToolCall(
        stack.proxy,
        'call_tool',
        {
          name: 'playwright_inspect',
          arguments: {
            sessionId: opened.sessionId,
            selector: 'h1',
          },
        },
        { context: qa },
      ));
      assert.equal(inspected.ok, true);
      assert.equal(inspected.text, 'Verified');

      let closed = parsePayload(await _routeToolCall(
        stack.proxy,
        'playwright_close',
        { sessionId: opened.sessionId },
        { context: qa },
      ));
      assert.equal(closed.ok, true);
      assert.equal(Object.keys(stack.operations.read().operations).length, 0);
      assert.equal(stack.heldLocks.size, 0);

      let denied = [
        {
          ctx: callerContext('code-reviewer', 'task-rev'),
          opts: {},
        },
        {
          ctx: { caller: { type: 'unidentified' } },
          opts: {},
        },
        {
          ctx: {
            ...qa,
            browserOrigin: true,
          },
          opts: { browserOrigin: true },
        },
      ];
      for (let {
        ctx,
        opts,
      } of denied) {
        let tools = opts.browserOrigin
          ? stack.mcp.visibleTools(ctx, opts)
          : await _callerTools(stack.proxy, ctx);
        assert.equal(tools.filter(tool => tool.name.startsWith('playwright_')).length, 0);
        let direct = await _routeToolCall(
          stack.proxy,
          'playwright_open',
          { url: 'http://127.0.0.1:4173/' },
          {
            context: ctx,
            ...opts,
          },
        );
        assert.equal(direct.isError, true);
        let viaCall = await _routeToolCall(
          stack.proxy,
          'call_tool',
          {
            name: 'playwright_open',
            arguments: { url: 'http://127.0.0.1:4173/' },
          },
          {
            context: ctx,
            ...opts,
          },
        );
        assert.equal(viaCall.isError, true);
      }

      let unavailableStates = [
        {
          enabled: false,
          available: false,
          reason: 'disabled',
        },
        {
          installed: false,
          available: false,
          reason: 'not installed',
        },
        {
          healthy: false,
          available: false,
          reason: 'unhealthy',
        },
      ];
      for (let bad of unavailableStates) {
        Object.assign(stack.status, {
          available: true,
          installed: true,
          enabled: true,
          healthy: true,
        }, bad);
        let tools = await _callerTools(stack.proxy, qa);
        assert.equal(tools.filter(tool => tool.name.startsWith('playwright_')).length, 0);
        let res = await _routeToolCall(
          stack.proxy,
          'playwright_open',
          { url: 'http://127.0.0.1:4173/' },
          { context: qa },
        );
        assert.equal(res.isError, true);
      }
      assert.equal(stack.state.launches.length, 1);
      assert.equal(Object.keys(stack.operations.read().operations).length, 0);
    } finally {
      await stack.cleanup();
    }
  });

  it('queues cross-project contention, cancels contender cleanly, then grants slot after close', async () => {
    let stack = createIntegratedStack();
    try {
      let projectA = callerContext('qa-engineer', 'project-a');
      let openedA = parsePayload(await _routeToolCall(
        stack.proxy,
        'playwright_open',
        { url: 'http://127.0.0.1:4173/a' },
        { context: projectA },
      ));
      assert.equal(openedA.ok, true);
      assert.equal(Object.keys(stack.operations.read().operations).length, 1);

      let abortB = new AbortController();
      let waitingB = stack.leases.reserve({
        project: 'project-b',
        signal: abortB.signal,
      });
      let rejectedB = assert.rejects(waitingB, /cancelled/i);
      for (let attempt = 0; attempt < 100; attempt++) {
        if (Object.values(stack.operations.read().operations).some(op => op.state === 'waiting')) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      let ops = Object.values(stack.operations.read().operations);
      assert.equal(ops.filter(op => op.state === 'running').length, 1);
      assert.equal(ops.filter(op => op.state === 'waiting').length, 1);

      abortB.abort(new Error('cancelled by project-b'));
      await rejectedB;
      assert.equal(stack.state.launches.length, 1);
      assert.equal(Object.keys(stack.operations.read().operations).length, 1);

      let queuedB = stack.leases.reserve({ project: 'project-b' });
      let closedA = parsePayload(await _routeToolCall(
        stack.proxy,
        'playwright_close',
        { sessionId: openedA.sessionId },
        { context: projectA },
      ));
      assert.equal(closedA.ok, true);

      let reservationB = await queuedB;
      let ranB = false;
      await reservationB.run(async () => {
        ranB = true;
      });
      assert.equal(ranB, true);
      assert.equal(Object.keys(stack.operations.read().operations).length, 0);
      assert.equal(stack.heldLocks.size, 0);
    } finally {
      await stack.cleanup();
    }
  });

  it('releases interactive leases on launch failure, goto failure, and shutdown for immediate reuse', async () => {
    let stack = createIntegratedStack();
    try {
      let qa = callerContext('qa-engineer', 'task-fail');
      stack.state.failLaunch = 'chromium binary failed to start';
      let infra = await _routeToolCall(
        stack.proxy,
        'playwright_open',
        { url: 'http://127.0.0.1:4173/i' },
        { context: qa },
      );
      assert.equal(infra.isError, true);
      assert.equal(parsePayload(infra).failureCategory, 'infrastructure');
      assert.equal(Object.keys(stack.operations.read().operations).length, 0);
      assert.equal(stack.heldLocks.size, 0);

      stack.state.failLaunch = null;
      stack.state.failGoto = 'ERR_CONNECTION_REFUSED';
      let app = await _routeToolCall(
        stack.proxy,
        'playwright_open',
        { url: 'http://127.0.0.1:4173/a' },
        { context: qa },
      );
      assert.equal(app.isError, true);
      assert.equal(parsePayload(app).failureCategory, 'application');
      assert.equal(Object.keys(stack.operations.read().operations).length, 0);
      assert.equal(stack.heldLocks.size, 0);

      stack.state.failGoto = null;
      let ok = parsePayload(await _routeToolCall(
        stack.proxy,
        'playwright_open',
        { url: 'http://127.0.0.1:4173/ok' },
        { context: qa },
      ));
      assert.equal(ok.ok, true);
      assert.equal(Object.keys(stack.operations.read().operations).length, 1);

      await stack.mcp.closeAll();
      assert.equal(Object.keys(stack.operations.read().operations).length, 0);
      assert.equal(stack.heldLocks.size, 0);
    } finally {
      await stack.cleanup();
    }
  });

  it('proves regression launchChrome end-to-end in isolated child process', () => {
    let stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap156-chrome-state-')));
    try {
      let child = runRegressionChromeProof(stateDir);
      assert.equal(child.status, 0, child.stderr || child.stdout);
      assert.equal(child.stdout.trim(), 'CHROME_PROOF_OK');
    } finally {
      fs.rmSync(stateDir, {
        recursive: true,
        force: true,
      });
    }
  });

  it('proves scripts/test-gate.js consumer reuse, stale rejection, and fail-fast when unavailable', async () => {
    let repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap156-gate-repo-')));
    let stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap156-gate-state-')));
    let emptyState = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap156-gate-empty-')));
    try {
      let provisioned = provisionIsolatedPlaywright(stateDir);
      let identity = `${provisioned.version}:${provisioned.browserRevision}`;

      execFileSync('git', [
        'init',
        '-q',
      ], { cwd: repo });
      execFileSync('git', [
        'config',
        'user.email',
        'qa@example.test',
      ], { cwd: repo });
      execFileSync('git', [
        'config',
        'user.name',
        'QA Proof',
      ], { cwd: repo });
      fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
      fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'node_modules', '.package-lock.json'), '{"lockfileVersion":3}\n');
      fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"gate-proof"}\n');
      fs.writeFileSync(path.join(repo, 'sample.test.js'), 'export const ok = true;\n');
      execFileSync('git', [
        'add',
        '.gitignore',
        'package.json',
        'sample.test.js',
      ], { cwd: repo });
      execFileSync('git', [
        'commit',
        '-q',
        '-m',
        'init',
      ], { cwd: repo });

      let subject = {
        gate: 'fast',
        files: ['sample.test.js'],
        environment: 'env-1',
      };
      let contentA = await readContent(repo, subject);
      let contentB = await readContent(repo, subject);
      assert.equal(contentA.key, contentB.key);
      assert.deepEqual(contentA.unknown, []);

      let records = new GateRecords(path.join(repo, '.git', 'test-gate'));
      let runId = records.create();
      let now = new Date().toISOString();
      records.write({
        id: runId,
        key: contentA.key,
        operation: `test-gate:proof:${contentA.key}`,
        caller: 'caller-1',
        before: [],
        gate: 'fast',
        files: ['sample.test.js'],
        commit: contentA.commit,
        unknown: [],
        outcome: 'passed',
        exitCode: 0,
        startedAt: now,
        endedAt: now,
        planned: ['fast'],
        suites: [
          {
            name: 'fast',
            passed: true,
            exitCode: 0,
            counts: {
              pass: 1,
              fail: 0,
              skip: 0,
              todo: 0,
            },
            skippedSuites: [],
            failures: [],
            problem: null,
            startedAt: now,
            endedAt: now,
            log: 'fast.log',
          },
        ],
      });
      assert.equal(records.reusablePass(contentB.key)?.id, runId);

      let runGateEnv = env => spawnSync(
        process.execPath,
        [
          TEST_GATE_SCRIPT,
          'inside-operation',
          'op-1',
          contentA.key,
          'env-1',
          'caller-1',
          'browser',
        ],
        {
          cwd: repo,
          env: {
            ...process.env,
            ...env,
          },
          encoding: 'utf8',
          timeout: 8000,
        },
      );

      let staleId = runGateEnv({
        PORTAL_STATE_DIR: stateDir,
        CHROME_PATH: provisioned.browserExecutable,
        PORTAL_MANAGED_PLAYWRIGHT_IDENTITY: `${identity}-stale`,
      });
      assert.equal(staleId.status, EXIT_CHANGED);
      assert.match(staleId.stdout, /managed Playwright changed/i);

      let staleChrome = runGateEnv({
        PORTAL_STATE_DIR: stateDir,
        CHROME_PATH: '/tmp/other-chrome',
        PORTAL_MANAGED_PLAYWRIGHT_IDENTITY: identity,
      });
      assert.equal(staleChrome.status, EXIT_CHANGED);

      let unavailable = runGateEnv({ PORTAL_STATE_DIR: emptyState });
      assert.equal(unavailable.status, 1);
      assert.match(unavailable.stdout, /managed Playwright is unavailable/i);

      fs.writeFileSync(path.join(repo, 'sample.test.js'), 'export const ok = false;\n');
      let dirty = await readContent(repo, subject);
      assert.ok(dirty.unknown.some(item => /uncommitted changes/i.test(item)));
    } finally {
      fs.rmSync(repo, {
        recursive: true,
        force: true,
      });
      fs.rmSync(stateDir, {
        recursive: true,
        force: true,
      });
      fs.rmSync(emptyState, {
        recursive: true,
        force: true,
      });
    }
  });
});
