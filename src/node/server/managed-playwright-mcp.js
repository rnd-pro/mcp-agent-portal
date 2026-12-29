import { randomUUID } from 'node:crypto';
import { taskScopeOf } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import {
  managedPlaywrightStatus,
  resolveManagedPlaywright,
  sanitizedManagedPlaywrightFailure,
} from '../browser/managed-playwright.js';
import {
  ELIGIBLE_PLAYWRIGHT_ROLES,
  MANAGED_PLAYWRIGHT_SERVER,
  MANAGED_PLAYWRIGHT_TOOLS,
  MANAGED_PLAYWRIGHT_TOOL_NAMES,
  MAX_TIMEOUT_MS,
  failureResult,
  jsonResult,
  refusedResult,
  validateCloseArgs,
  validateInspectArgs,
  validateOpenArgs,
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

const BOUNDED_ACTION_INTERRUPTED = Symbol('managedPlaywrightActionInterrupted');

function createBoundedActionError(message, kind) {
  let error = new Error(message);
  error[BOUNDED_ACTION_INTERRUPTED] = kind;
  return error;
}

function isBoundedActionInterruption(error) {
  return Boolean(error && error[BOUNDED_ACTION_INTERRUPTED]);
}

function abortErrorFromSignal(signal, label) {
  let reason = signal.reason;
  let message = reason instanceof Error
    ? reason.message
    : (typeof reason === 'string' && reason
      ? reason
      : `Managed Playwright ${label} was cancelled.`);
  return createBoundedActionError(message, 'cancelled');
}

function linkAbortSignals(signals) {
  let controller = new AbortController();
  let listeners = [];
  let abort = source => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  for (let signal of signals.filter(Boolean)) {
    if (signal.aborted) {
      abort(signal);
      break;
    }
    let listener = () => abort(signal);
    signal.addEventListener('abort', listener, {
      once: true,
    });
    listeners.push([
      signal,
      listener,
    ]);
  }
  return {
    controller,
    signal: controller.signal,
    dispose() {
      for (let [signal, listener] of listeners) {
        signal.removeEventListener('abort', listener);
      }
    },
  };
}

async function runBoundedAction(operation, {
  timeout,
  actionWatchdogMs,
  signals = [],
  label,
}) {
  let watchdogMs = timeout > 0
    ? Math.min(timeout, actionWatchdogMs)
    : actionWatchdogMs;
  let linked = linkAbortSignals(signals);
  if (linked.signal.aborted) {
    linked.dispose();
    throw abortErrorFromSignal(linked.signal, label);
  }
  let timer = null;
  let settled = false;
  let actionPromise = Promise.resolve().then(operation);
  actionPromise.catch(() => {});
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      let finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      onAbort = () => finish(reject, abortErrorFromSignal(linked.signal, label));
      linked.signal.addEventListener('abort', onAbort, {
        once: true,
      });
      timer = setTimeout(() => {
        finish(reject, createBoundedActionError(
          `Managed Playwright ${label} timed out after ${watchdogMs}ms.`,
          'timeout',
        ));
      }, watchdogMs);
      actionPromise.then(
        value => finish(resolve, value),
        error => finish(reject, error),
      );
    });
  } finally {
    clearTimeout(timer);
    if (onAbort) linked.signal.removeEventListener('abort', onAbort);
    linked.dispose();
  }
}

async function closeSessionOnce(session, sessions) {
  if (session.closing) return session.closing;
  sessions.delete(session.id);
  if (session.controller && !session.controller.signal.aborted) {
    session.controller.abort(new DOMException('Managed Playwright session closed.', 'AbortError'));
  }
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

function createActionRunner(timeout, actionWatchdogMs, signals) {
  return (label, operation) => runBoundedAction(operation, {
    timeout,
    actionWatchdogMs,
    signals,
    label,
  });
}

async function setupBrowserPage(session, args, runAction) {
  let contextOptions = args.viewport ? { viewport: { ...args.viewport } } : {};
  let browserContext = await runAction('context setup', () => session.browserSession.newContext(contextOptions));
  session.browserContext = browserContext;
  session.page = await runAction('page setup', () => browserContext.newPage());
}

async function handleOpen(state, args, options) {
  let validationError = validateOpenArgs(args);
  if (validationError) return refusedResult(validationError, { failureCategory: 'validation' });

  let visible = args.visible === true;
  let headless = !visible;
  let launchOptions = {
    headless,
  };
  if (args.timeout !== undefined) launchOptions.timeout = args.timeout;

  let linkedOpen = linkAbortSignals([
    options.signal,
  ]);
  let inFlight = {
    controller: linkedOpen.controller,
    session: null,
  };
  state.inFlightOpens.add(inFlight);

  try {
    let browserSession;
    try {
      browserSession = await state.resolveRuntime().launch(launchOptions, {
        project: options.projectRoot,
        taskId: options.context?.verifiedTaskId ?? null,
        runId: options.context?.caller?.runId ?? null,
        signal: linkedOpen.signal,
      });
    } catch (error) {
      return failureResult('infrastructure', state.sanitizeFailure(error));
    }

    let closedPromise = browserSession.closed?.catch(() => {});
    let sessionId = randomUUID();
    let session = {
      id: sessionId,
      ownerKey: ownerKeyOf(options.context),
      browserSession,
      browserContext: null,
      page: null,
      visible,
      controller: new AbortController(),
      closing: null,
    };
    inFlight.session = session;
    let runAction = createActionRunner(args.timeout, state.actionWatchdogMs, [
      linkedOpen.signal,
      session.controller.signal,
      browserSession.signal,
    ]);

    try {
      await setupBrowserPage(session, args, runAction);
    } catch (error) {
      await closeSessionOnce(session, state.sessions);
      return failureResult('infrastructure', state.sanitizeFailure(error));
    }

    try {
      let gotoOptions = {
        waitUntil: 'domcontentloaded',
      };
      if (args.timeout !== undefined) gotoOptions.timeout = args.timeout;
      await runAction('navigation', () => session.page.goto(args.url.trim(), gotoOptions));
      let title = typeof session.page.title === 'function'
        ? await runAction('title lookup', () => session.page.title())
        : '';
      let currentUrl = typeof session.page.url === 'function' ? session.page.url() : args.url.trim();
      if (linkedOpen.signal.aborted || session.controller.signal.aborted) {
        throw abortErrorFromSignal(
          linkedOpen.signal.aborted ? linkedOpen.signal : session.controller.signal,
          'open',
        );
      }
      state.sessions.set(sessionId, session);
      if (closedPromise && typeof closedPromise.finally === 'function') {
        closedPromise.finally(() => {
          state.sessions.delete(sessionId);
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
      await closeSessionOnce(session, state.sessions);
      return failureResult('application', state.sanitizeFailure(error));
    }
  } finally {
    state.inFlightOpens.delete(inFlight);
    linkedOpen.dispose();
  }
}

async function handleInspect(state, args, options) {
  let validationError = validateInspectArgs(args);
  if (validationError) return refusedResult(validationError, { failureCategory: 'validation' });

  let session = state.sessions.get(args.sessionId);
  if (!session || session.ownerKey !== ownerKeyOf(options.context)) {
    return refusedResult('Managed Playwright session was not found for this caller.');
  }

  session.browserSession.touch?.();
  let runAction = createActionRunner(args.timeout, state.actionWatchdogMs, [
    options.signal,
    session.controller.signal,
    session.browserSession.signal,
  ]);
  try {
    if (args.url !== undefined) {
      let gotoOptions = {
        waitUntil: 'domcontentloaded',
      };
      if (args.timeout !== undefined) gotoOptions.timeout = args.timeout;
      await runAction('navigation', () => session.page.goto(args.url.trim(), gotoOptions));
    }
    let title = typeof session.page.title === 'function'
      ? await runAction('title lookup', () => session.page.title())
      : '';
    let currentUrl = typeof session.page.url === 'function' ? session.page.url() : '';
    let text = null;
    if (args.selector !== undefined) {
      let locator = session.page.locator(args.selector).first();
      let textOptions = args.timeout !== undefined ? { timeout: args.timeout } : {};
      text = await runAction('selector lookup', () => locator.textContent(textOptions));
    }
    return jsonResult({
      ok: true,
      sessionId: session.id,
      url: currentUrl,
      title,
      text,
    });
  } catch (error) {
    if (isBoundedActionInterruption(error)) {
      await closeSessionOnce(session, state.sessions);
    }
    return failureResult('application', state.sanitizeFailure(error));
  }
}

async function handleClose(state, args, options) {
  let validationError = validateCloseArgs(args);
  if (validationError) return refusedResult(validationError, { failureCategory: 'validation' });
  let session = state.sessions.get(args.sessionId);
  if (!session || session.ownerKey !== ownerKeyOf(options.context)) {
    return refusedResult('Managed Playwright session was not found for this caller.');
  }
  let errors = await closeSessionOnce(session, state.sessions);
  if (errors.length) {
    return failureResult('infrastructure', state.sanitizeFailure(errors[0]));
  }
  return jsonResult({
    ok: true,
    sessionId: session.id,
    closed: true,
  });
}

const TOOL_HANDLERS = {
  playwright_open: handleOpen,
  playwright_inspect: handleInspect,
  playwright_close: handleClose,
};

/**
 * @param {object} [deps]
 * @param {() => object} [deps.getStatus]
 * @param {() => { launch: Function }} [deps.resolveRuntime]
 * @param {(error: unknown) => string} [deps.sanitizeFailure]
 * @param {number} [deps.actionWatchdogMs]
 * @returns {object}
 */
export function createManagedPlaywrightMcp({
  getStatus = managedPlaywrightStatus,
  resolveRuntime = resolveManagedPlaywright,
  sanitizeFailure = sanitizedManagedPlaywrightFailure,
  actionWatchdogMs = MAX_TIMEOUT_MS,
} = {}) {
  let state = {
    sessions: new Map(),
    inFlightOpens: new Set(),
    resolveRuntime,
    sanitizeFailure,
    actionWatchdogMs,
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
      let handler = Object.hasOwn(TOOL_HANDLERS, toolName) ? TOOL_HANDLERS[toolName] : null;
      if (!handler) {
        return refusedResult(`Unknown managed Playwright tool: ${toolName}`);
      }
      return handler(state, args, options);
    },
    async closeAll() {
      let inFlight = [...state.inFlightOpens];
      for (let entry of inFlight) {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(
            new DOMException('Managed Playwright MCP server is shutting down.', 'AbortError'),
          );
        }
      }
      let toClose = new Set([
        ...state.sessions.values(),
        ...inFlight.map(entry => entry.session).filter(Boolean),
      ]);
      let results = await Promise.all([...toClose].map(session => closeSessionOnce(session, state.sessions)));
      return results.flat();
    },
  };
}
