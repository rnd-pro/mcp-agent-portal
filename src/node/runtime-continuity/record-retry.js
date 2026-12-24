const RETRY_MS = 1000;

/**
 * Write a record that others act on, and try again until it is written. The first attempt is made at once.
 * @param {() => void} write
 * @param {{label: string, retryMs?: number}} options
 * @returns {Promise<void>}
 */
export async function untilRecorded(write, { label, retryMs = RETRY_MS }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      write();
      return;
    } catch (error) {
      if (attempt === 1) console.error(`${label} not recorded, trying again:`, error.message);
      await new Promise(resolve => setTimeout(resolve, retryMs));
    }
  }
}
