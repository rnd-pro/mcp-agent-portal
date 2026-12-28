import { randomUUID } from 'node:crypto';
import { taskScopeOf } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import {
  managedPlaywrightStatus,
  resolveManagedPlaywright,
  sanitizedManagedPlaywrightFailure,
} from '../browser/managed-playwright.js';
import {
  CLOSE_ALLOWED_KEYS,
  ELIGIBLE_PLAYWRIGHT_ROLES,
  INSPECT_ALLOWED_KEYS,
  MANAGED_PLAYWRIGHT_SERVER,
  MANAGED_PLAYWRIGHT_TOOLS,
  MANAGED_PLAYWRIGHT_TOOL_NAMES,
  OPEN_ALLOWED_KEYS,
  failureResult,
  jsonResult,
  refusedResult,
  validatePlainObject,
  validateTimeout,
  validateUrl,
  validateViewport,
} from './managed-playwright-mcp-schema.js';

export {
  ELIGIBLE_PLAYWRIGHT_ROLES,
  MANAGED_PLAYWRIGHT_SERVER,
  MANAGED_PLAYWRIGHT_TOOLS,
};

function ownerKeyOf(context) {
  let slug = typeof context?.verifiedSlug === 'string' ? context.verifiedSlug.trim() : '';
  let taskId = typeof context?.verifiedTaskId === 'string' ? context.verifiedTaskId.trim() : '';
  return `${slug}:${taskId || 'no-task'}`;
}

/**
 * @param {object|null|undefined} context
 * @param {{ browserOrigin?: boolean }} [options]
 * @returns {string|null}
 */
export function managedPlaywrightRoleRefusal(context, options = {}) {
  if (options?.browserOrigin) {
    return 'Managed Playwright tools are not available to browser-origin callers.';
  }
  if (context?.caller?.type === 'unidentified') {
    return 'Managed Playwright tools require a server-verified agent identity.';
  }
  let slug = typeof context?.verifiedSlug === 'string' ? context.verifiedSlug.trim() : '';
  if (!slug) {
    return 'Managed Playwright tools require a server-verified agent identity.';
  }
  let scope = taskScopeOf(context?.verifiedScope);
  let scopeRole = typeof scope?.role === 'string'
    ? scope.role.trim()
    : (typeof context?.verifiedScope?.role === 'string' ? context.verifiedScope.role.trim() : '');
  if (scopeRole && scopeRole !== slug) {
    return 'Managed Playwright caller identity conflicts with verified task scope.';
  }
  if (!ELIGIBLE_PLAYWRIGHT_ROLES.has(slug)) {
    return `Role "${slug}" is not permitted to use managed Playwright tools.`;
  }
  return null;
}

function availabilityRefusal(getStatus, sanitizeFailure) {
  let status;
  try {
    status = getStatus();
  } catch (error) {
    return sanitizeFailure(error);
  }
  if (!status || typeof status !== 'object') {
    return 'Managed Playwright status is unavailable.';
  }
  if (status.available && status.installed && status.enabled && status.healthy !== false) {
    return null;
  }
  return status.reason || 'Managed Playwright is not installed, enabled, and healthy.';
}

async function closeSessionOnce(session, sessions) {
  if (session.closing) return session.closing;
  sessions.delete(session.id);
  session.closing = Promise.resolve().then(async () => {
    let errors = [];
    if (session.browserContext?.close) {
      try {
        await session.browserContext.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (session.browserSession?.close) {
      try {
        await session.browserSession.close();
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  });
  return session.closing;
}

/**
 * @param {object} [deps]
 * @param {() => object} [deps.getStatus]
 * @param {() => { launch: Function }} [deps.resolveRuntime]
 * @param {(error: unknown) => string} [deps.sanitizeFailure]
 * @returns {object}
 */
export function createManagedPlaywrightMcp({
  getStatus = managedPlaywrightStatus,
  resolveRuntime = resolveManagedPlaywright,
  sanitizeFailure = sanitizedManagedPlaywrightFailure,
} = {}) {
  let sessions = new Map();

  async function handleOpen(args, options) {
    let objectError = validatePlainObject(args, OPEN_ALLOWED_KEYS, 'playwright_open');
    if (objectError) return refusedResult(objectError, { failureCategory: 'validation' });
    let urlError = validateUrl(args.url);
    if (urlError) return refusedResult(urlError, { failureCategory: 'validation' });
    if (args.visible !== undefined && typeof args.visible !== 'boolean') {
      return refusedResult('visible must be a boolean.', { failureCategory: 'validation' });
    }
    let timeoutError = validateTimeout(args.timeout);
    if (timeoutError) return refusedResult(timeoutError, { failureCategory: 'validation' });
    let viewportError = validateViewport(args.viewport);
    if (viewportError) return refusedResult(viewportError, { failureCategory: 'validation' });

    let visible = args.visible === true;
    let headless = !visible;
    let launchOptions = {
      headless,
    };
    if (args.timeout !== undefined) launchOptions.timeout = args.timeout;

    let browserSession;
    try {
      let runtime = resolveRuntime();
      browserSession = await runtime.launch(launchOptions, {
        project: options.projectRoot,
        taskId: options.context?.verifiedTaskId ?? null,
        runId: options.context?.caller?.runId ?? null,
        signal: options.signal,
      });
    } catch (error) {
      return failureResult('infrastructure', sanitizeFailure(error));
    }

    let closedPromise = browserSession.closed?.catch(() => {});
    let browserContext = null;
    let page = null;
    let sessionId = randomUUID();
    let session = {
      id: sessionId,
      ownerKey: ownerKeyOf(options.context),
      browserSession,
      browserContext: null,
      page: null,
      visible,
      closing: null,
    };

    try {
      let contextOptions = args.viewport ? { viewport: { ...args.viewport } } : {};
      browserContext = await browserSession.newContext(contextOptions);
      session.browserContext = browserContext;
      page = await browserContext.newPage();
      session.page = page;
    } catch (error) {
      await closeSessionOnce(session, sessions);
      return failureResult('infrastructure', sanitizeFailure(error));
    }

    try {
      let gotoOptions = {
        waitUntil: 'domcontentloaded',
      };
      if (args.timeout !== undefined) gotoOptions.timeout = args.timeout;
      await page.goto(args.url.trim(), gotoOptions);
      let title = typeof page.title === 'function' ? await page.title() : '';
      let currentUrl = typeof page.url === 'function' ? page.url() : args.url.trim();
      sessions.set(sessionId, session);
      if (closedPromise && typeof closedPromise.finally === 'function') {
        closedPromise.finally(() => {
          sessions.delete(sessionId);
        });
      }
      return jsonResult({
        ok: true,
        sessionId,
        url: currentUrl,
        title,
        headless,
        visible,
        isolated: true,
        sandboxed: true,
      });
    } catch (error) {
      await closeSessionOnce(session, sessions);
      return failureResult('application', sanitizeFailure(error));
    }
  }

  async function handleInspect(args, options) {
    let objectError = validatePlainObject(args, INSPECT_ALLOWED_KEYS, 'playwright_inspect');
    if (objectError) return refusedResult(objectError, { failureCategory: 'validation' });
    if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
      return refusedResult('sessionId must be a non-empty string.', { failureCategory: 'validation' });
    }
    if (args.url !== undefined) {
      let urlError = validateUrl(args.url);
      if (urlError) return refusedResult(urlError, { failureCategory: 'validation' });
    }
    if (args.selector !== undefined && (typeof args.selector !== 'string' || !args.selector.trim())) {
      return refusedResult('selector must be a non-empty string.', { failureCategory: 'validation' });
    }
    let timeoutError = validateTimeout(args.timeout);
    if (timeoutError) return refusedResult(timeoutError, { failureCategory: 'validation' });

    let session = sessions.get(args.sessionId);
    if (!session || session.ownerKey !== ownerKeyOf(options.context)) {
      return refusedResult('Managed Playwright session was not found for this caller.');
    }

    session.browserSession.touch?.();
    try {
      if (args.url !== undefined) {
        let gotoOptions = {
          waitUntil: 'domcontentloaded',
        };
        if (args.timeout !== undefined) gotoOptions.timeout = args.timeout;
        await session.page.goto(args.url.trim(), gotoOptions);
      }
      let title = typeof session.page.title === 'function' ? await session.page.title() : '';
      let currentUrl = typeof session.page.url === 'function' ? session.page.url() : '';
      let text = null;
      if (args.selector !== undefined) {
        let locator = session.page.locator(args.selector).first();
        let textOptions = args.timeout !== undefined ? { timeout: args.timeout } : {};
        text = await locator.textContent(textOptions);
      }
      return jsonResult({
        ok: true,
        sessionId: session.id,
        url: currentUrl,
        title,
        text,
      });
    } catch (error) {
      return failureResult('application', sanitizeFailure(error));
    }
  }

  async function handleClose(args, options) {
    let objectError = validatePlainObject(args, CLOSE_ALLOWED_KEYS, 'playwright_close');
    if (objectError) return refusedResult(objectError, { failureCategory: 'validation' });
    if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
      return refusedResult('sessionId must be a non-empty string.', { failureCategory: 'validation' });
    }
    let session = sessions.get(args.sessionId);
    if (!session || session.ownerKey !== ownerKeyOf(options.context)) {
      return refusedResult('Managed Playwright session was not found for this caller.');
    }
    let errors = await closeSessionOnce(session, sessions);
    if (errors.length) {
      return failureResult('infrastructure', sanitizeFailure(errors[0]));
    }
    return jsonResult({
      ok: true,
      sessionId: session.id,
      closed: true,
    });
  }

  let handlers = {
    playwright_open: handleOpen,
    playwright_inspect: handleInspect,
    playwright_close: handleClose,
  };

  return {
    isToolName(name) {
      return MANAGED_PLAYWRIGHT_TOOL_NAMES.has(String(name || ''));
    },
    toolDefinitions() {
      return MANAGED_PLAYWRIGHT_TOOLS;
    },
    visibleTools(context, options = {}) {
      if (managedPlaywrightRoleRefusal(context, options)) return [];
      if (availabilityRefusal(getStatus, sanitizeFailure)) return [];
      return MANAGED_PLAYWRIGHT_TOOLS;
    },
    discoverEntries(context, options = {}) {
      return this.visibleTools(context, options).map(tool => ({
        tool,
        server: MANAGED_PLAYWRIGHT_SERVER,
      }));
    },
    async callTool(toolName, args = {}, options = {}) {
      let roleRefusal = managedPlaywrightRoleRefusal(options.context, options);
      if (roleRefusal) return refusedResult(roleRefusal);
      let statusRefusal = availabilityRefusal(getStatus, sanitizeFailure);
      if (statusRefusal) return refusedResult(statusRefusal);
      let handler = Object.hasOwn(handlers, toolName) ? handlers[toolName] : null;
      if (!handler) {
        return refusedResult(`Unknown managed Playwright tool: ${toolName}`);
      }
      return handler(args, options);
    },
    async closeAll() {
      let active = [...sessions.values()];
      let results = await Promise.all(active.map(session => closeSessionOnce(session, sessions)));
      return results.flat();
    },
  };
}
