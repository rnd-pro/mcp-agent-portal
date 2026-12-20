/**
 * A hidden tab, or a headless page that paints only on demand, produces no animation frames. Start-up and selection
 * work that only waits for the first layout must still run there, so a frame wait is bounded.
 */
export const FRAME_FALLBACK_MS = 100;

/**
 * Runs `callback` once: on the next animation frame, or after `timeoutMs` when no frame comes first.
 * @param {() => void} callback
 * @param {number} [timeoutMs]
 * @returns {() => void} Cancels the pending run
 */
export function frameOrTimeout(callback, timeoutMs = FRAME_FALLBACK_MS) {
  let done = false;
  let frame = 0;
  let timer = null;
  let requestFrame = globalThis.requestAnimationFrame;
  let cancel = () => {
    done = true;
    clearTimeout(timer);
    if (frame) globalThis.cancelAnimationFrame?.(frame);
  };
  let run = () => {
    if (done) return;
    cancel();
    callback();
  };
  timer = setTimeout(run, typeof requestFrame === 'function' ? timeoutMs : 0);
  if (typeof requestFrame === 'function') frame = requestFrame(run);
  return cancel;
}
