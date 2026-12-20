import { tPortal } from '../../common/localization.js';

/**
 * Tab operations with a busy state and rollback, for the project tab strip.
 *
 * `run(ids, operation)` marks the tabs busy and renders, applies the optimistic change, waits for the request,
 * and on failure rolls the change back and reports the server's text. A second operation on a busy tab is refused
 * (returns false without a request), so a double click sends one request.
 * @param {object} options
 * @param {() => void} options.render Draws the tabs again (busy flags, rolled back state)
 * @param {(message: string) => void} options.notify Shows a failure to the user
 */
export function createTabOperations({ render, notify }) {
  /** @type {Set<string>} */
  let busyIds = new Set();

  return {
    /**
     * @param {string[]} ids Tabs the operation changes
     * @param {object} operation
     * @param {() => Promise<unknown>} operation.request
     * @param {string} operation.failureKey Locale key of the failure text, with an `{error}` parameter
     * @param {() => void} [operation.apply] Optimistic change shown while the request runs
     * @param {() => void} [operation.rollback] Undoes `apply` after a failure
     * @returns {Promise<boolean>} true once the server confirmed the change
     */
    async run(ids, { request, failureKey, apply, rollback }) {
      if (ids.some((id) => busyIds.has(id))) return false;
      ids.forEach((id) => busyIds.add(id));
      apply?.();
      render();
      try {
        await request();
        return true;
      } catch (error) {
        rollback?.();
        notify(tPortal(failureKey, {
          error: /** @type {any} */ (error)?.message || String(error),
        }));
        return false;
      } finally {
        ids.forEach((id) => busyIds.delete(id));
        render();
      }
    },

    /**
     * @param {string} id
     * @returns {boolean}
     */
    isBusy(id) {
      return busyIds.has(id);
    },

    get busy() {
      return busyIds.size > 0;
    },
  };
}
