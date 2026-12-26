import { pathToFileURL } from 'node:url';

function validateLaunchOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Managed Chromium launch options must be an object. Use headless or timeout only.');
  }
  let validators = {
    headless: value => typeof value === 'boolean',
    timeout: value => Number.isFinite(value) && value >= 0,
  };
  let invalidMessages = {
    headless: 'must be a boolean',
    timeout: 'must be a non-negative number',
  };
  let safeOptions = {};
  for (let [key, value] of Object.entries(options)) {
    if (!Object.hasOwn(validators, key)) {
      throw new Error(
        `Managed Chromium launch does not accept "${key}". Use headless or timeout only.`,
      );
    }
    let validate = validators[key];
    if (!validate(value)) {
      throw new Error(
        `Managed Chromium ${key} ${invalidMessages[key]}. Remove the invalid option and retry.`,
      );
    }
    safeOptions[key] = value;
  }
  return safeOptions;
}

/**
 * @param {{
 *   withManagedLock: (operation: () => Promise<unknown>) => Promise<unknown>,
 *   getStatus: () => Record<string, unknown>,
 *   leases: {
 *     reserve: () => () => void,
 *     track: (browser: { once: (event: string, callback: () => void) => unknown }, release: () => void) => void,
 *   },
 * }} dependencies
 * @returns {(entry: string, status: Record<string, unknown>, launchInputs: object, options: object) => Promise<unknown>}
 */
export function createManagedPlaywrightLauncher({ withManagedLock, getStatus, leases }) {
  return async (entry, status, launchInputs, options) => {
    let safeOptions = validateLaunchOptions(options);
    return withManagedLock(async () => {
      let current = getStatus();
      if (!current.available || current.version !== status.version) {
        throw new Error('Managed Playwright changed before launch. Refresh health and retry.');
      }
      let releaseLease = leases.reserve();
      try {
        let playwright = await import(pathToFileURL(entry).href);
        let browser = await playwright.chromium.launch({
          ...safeOptions,
          ...launchInputs,
        });
        leases.track(browser, releaseLease);
        return browser;
      } catch (error) {
        releaseLease();
        throw error;
      }
    });
  };
}
