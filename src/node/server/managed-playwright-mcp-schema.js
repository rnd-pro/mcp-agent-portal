export const MANAGED_PLAYWRIGHT_SERVER = 'playwright';

export const ELIGIBLE_PLAYWRIGHT_ROLES = new Set([
  'qa-engineer',
  'ui-engineer',
  'ui-designer',
  'tooling-engineer',
]);

const ALLOWED_URL_PROTOCOLS = new Set([
  'http:',
  'https:',
]);

export const OPEN_ALLOWED_KEYS = new Set([
  'url',
  'visible',
  'timeout',
  'viewport',
]);

export const INSPECT_ALLOWED_KEYS = new Set([
  'sessionId',
  'url',
  'selector',
  'timeout',
]);

export const CLOSE_ALLOWED_KEYS = new Set([
  'sessionId',
]);

export const MAX_TIMEOUT_MS = 30_000;

export const MANAGED_PLAYWRIGHT_TOOLS = Object.freeze([
  {
    name: 'playwright_open',
    description: 'Open a URL in an isolated, sandboxed managed Chromium session (headless by default; set visible: true to opt into a visible window).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'url',
      ],
      properties: {
        url: {
          type: 'string',
          description: 'HTTP, HTTPS, or about:blank URL to open.',
        },
        visible: {
          type: 'boolean',
          description: 'Explicit opt-in for a visible browser window. Defaults to false (headless).',
        },
        timeout: {
          type: 'number',
          description: 'Optional launch and navigation timeout in milliseconds (0-30000). A value of 0 disables Playwright\'s own timeout while remaining bounded by the outer managed watchdog (up to 30000 ms).',
        },
        viewport: {
          type: 'object',
          additionalProperties: false,
          properties: {
            width: {
              type: 'number',
            },
            height: {
              type: 'number',
            },
          },
        },
      },
    },
  },
  {
    name: 'playwright_inspect',
    description: 'Inspect or navigate an active managed Chromium session owned by the caller.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'sessionId',
      ],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session identifier returned by playwright_open.',
        },
        url: {
          type: 'string',
          description: 'Optional HTTP, HTTPS, or about:blank URL to navigate to before inspecting.',
        },
        selector: {
          type: 'string',
          description: 'Optional CSS selector whose first matching element text should be returned.',
        },
        timeout: {
          type: 'number',
          description: 'Optional action timeout in milliseconds (0-30000). A value of 0 disables Playwright\'s own timeout while remaining bounded by the outer managed watchdog (up to 30000 ms).',
        },
      },
    },
  },
  {
    name: 'playwright_close',
    description: 'Close an active managed Chromium session owned by the caller.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'sessionId',
      ],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session identifier returned by playwright_open.',
        },
      },
    },
  },
]);

export const MANAGED_PLAYWRIGHT_TOOL_NAMES = new Set(
  MANAGED_PLAYWRIGHT_TOOLS.map(tool => tool.name),
);

/**
 * @param {object} value
 * @param {object} [extra]
 * @returns {object}
 */
export function jsonResult(value, extra = {}) {
  return {
    ...extra,
    content: [
      {
        type: 'text',
        text: JSON.stringify(value, null, 2),
      },
    ],
  };
}

/**
 * @param {string} reason
 * @param {object} [extra]
 * @returns {object}
 */
export function refusedResult(reason, extra = {}) {
  return jsonResult({
    ok: false,
    refused: true,
    error: reason,
    ...extra,
  }, {
    isError: true,
  });
}

/**
 * @param {string} failureCategory
 * @param {string} message
 * @returns {object}
 */
export function failureResult(failureCategory, message) {
  return jsonResult({
    ok: false,
    failureCategory,
    error: message,
  }, {
    isError: true,
  });
}

/**
 * @param {unknown} value
 * @param {Set<string>} allowedKeys
 * @param {string} toolName
 * @returns {string|null}
 */
export function validatePlainObject(value, allowedKeys, toolName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return `${toolName} arguments must be a JSON object.`;
  }
  for (let key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      return `${toolName} does not accept argument "${key}".`;
    }
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
export function validateUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return 'url must be a non-empty string.';
  }
  let trimmed = value.trim();
  if (trimmed === 'about:blank') return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'url must be a valid http, https, or about:blank URL.';
  }
  if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
    return 'url protocol must be http, https, or about:blank.';
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
export function validateTimeout(value) {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    return `timeout must be a finite number between 0 and ${MAX_TIMEOUT_MS}.`;
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
export function validateViewport(value) {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'viewport must be an object with positive width and height.';
  }
  let keys = Object.keys(value);
  if (keys.some(key => key !== 'width' && key !== 'height')) {
    return 'viewport only accepts width and height.';
  }
  let validWidth = typeof value.width === 'number' && Number.isFinite(value.width) && value.width > 0;
  let validHeight = typeof value.height === 'number' && Number.isFinite(value.height) && value.height > 0;
  if (!validWidth || !validHeight) {
    return 'viewport width and height must be positive numbers.';
  }
  return null;
}

/**
 * @param {unknown} args
 * @returns {string|null}
 */
export function validateOpenArgs(args) {
  let objectError = validatePlainObject(args, OPEN_ALLOWED_KEYS, 'playwright_open');
  if (objectError) return objectError;
  let urlError = validateUrl(args.url);
  if (urlError) return urlError;
  if (args.visible !== undefined && typeof args.visible !== 'boolean') {
    return 'visible must be a boolean.';
  }
  let timeoutError = validateTimeout(args.timeout);
  if (timeoutError) return timeoutError;
  return validateViewport(args.viewport);
}

/**
 * @param {unknown} args
 * @returns {string|null}
 */
export function validateInspectArgs(args) {
  let objectError = validatePlainObject(args, INSPECT_ALLOWED_KEYS, 'playwright_inspect');
  if (objectError) return objectError;
  if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
    return 'sessionId must be a non-empty string.';
  }
  if (args.url !== undefined) {
    let urlError = validateUrl(args.url);
    if (urlError) return urlError;
  }
  if (args.selector !== undefined && (typeof args.selector !== 'string' || !args.selector.trim())) {
    return 'selector must be a non-empty string.';
  }
  return validateTimeout(args.timeout);
}

/**
 * @param {unknown} args
 * @returns {string|null}
 */
export function validateCloseArgs(args) {
  let objectError = validatePlainObject(args, CLOSE_ALLOWED_KEYS, 'playwright_close');
  if (objectError) return objectError;
  if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
    return 'sessionId must be a non-empty string.';
  }
  return null;
}
