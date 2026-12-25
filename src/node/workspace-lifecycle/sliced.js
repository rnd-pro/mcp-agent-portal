const SLICE_MS = 5;

/**
 * For a long walk on the main thread: awaited after each step, it lets other work run once the slice is used up.
 *
 * @returns {() => Promise<void>|undefined}
 */
export function createPacer() {
  let end = performance.now() + SLICE_MS;
  return () => {
    if (performance.now() < end) return undefined;
    return new Promise((resolve) => {
      setImmediate(() => {
        end = performance.now() + SLICE_MS;
        resolve();
      });
    });
  };
}
