const MAX_PENDING_READS = 4;

/**
 * Share the Drive request limit across preparations using the same Team Memory cache.
 * @returns {<T>(read: () => Promise<T>) => Promise<T>}
 */
export function createReadLimiter() {
  let active = 0;
  let waiting = [];
  return async read => {
    if (active < MAX_PENDING_READS) active++;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      return await read();
    } finally {
      // Hand the slot directly to the oldest waiter, even if its predecessor failed.
      if (waiting.length) waiting.shift()();
      else active--;
    }
  };
}

/**
 * Finish only the current group on failure. Return results or surface the first error
 * in catalog order so budgets, prompts and refusal reasons remain reproducible.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} read
 * @returns {Promise<R[]>}
 */
export async function readInOrder(items, read) {
  let values = [];
  for (let start = 0; start < items.length; start += MAX_PENDING_READS) {
    let group = items.slice(start, start + MAX_PENDING_READS);
    let results = await Promise.allSettled(group.map(async item => read(item)));
    for (let result of results) {
      if (result.status === 'rejected') throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}
