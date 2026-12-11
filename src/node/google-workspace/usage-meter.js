import fs from 'node:fs';

import { writeJsonAtomic } from '../ops/file-lock.js';

/** Standard Tier: 5,000 MCP requests per project per product per day, reset at midnight Pacific time. */
export const DEFAULT_DAILY_LIMIT = 5000;
const QUOTA_TIME_ZONE = 'America/Los_Angeles';
const ALERT_LEVELS = [
  0.8,
  1,
];

const pacificParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: QUOTA_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function pacific(epochMs) {
  let parts = Object.fromEntries(pacificParts.formatToParts(new Date(epochMs)).map(part => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    secondsIntoDay: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second),
  };
}

/**
 * Counts this installation's Workspace MCP requests per product and consumer for the current quota day, keeps
 * them in `filePath` across restarts, raises an alert at 80 % and 100 % of the daily limit, and paces polling
 * so a poller leaves `reserveRatio` of the day's budget to agents.
 * @param {object} options
 * @param {string} options.filePath
 * @param {number} [options.dailyLimit]
 * @param {(alert: { reason: string, product: string, used: number, limit: number }) => void} [options.onAlert]
 * @param {() => number} [options.now]
 */
export function createUsageMeter(options) {
  let { filePath, dailyLimit = DEFAULT_DAILY_LIMIT, onAlert = () => {}, now = Date.now } = options;
  let state = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : {};

  function today() {
    let { date } = pacific(now());
    if (state.date !== date) {
      state = {
        date,
        products: {},
        alerted: {},
      };
    }
    return state;
  }

  function used(product) {
    return today().products[product]?.total ?? 0;
  }

  return {
    dailyLimit,

    /**
     * @param {string} product
     * @param {string} consumer
     */
    record(product, consumer) {
      let day = today();
      let counts = day.products[product] ??= {
        total: 0,
      };
      counts.total += 1;
      counts[consumer] = (counts[consumer] ?? 0) + 1;
      writeJsonAtomic(filePath, day);
      for (let level of ALERT_LEVELS) {
        let key = `${product}:${level}`;
        if (counts.total < dailyLimit * level || day.alerted[key]) continue;
        day.alerted[key] = true;
        writeJsonAtomic(filePath, day);
        onAlert({
          reason: level >= 1 ? 'quota_exhausted' : 'quota_warning',
          product,
          used: counts.total,
          limit: dailyLimit,
        });
      }
    },

    /** @returns {{ date: string, dailyLimit: number, products: Record<string, Record<string, number>> }} */
    snapshot() {
      let day = today();
      return {
        date: day.date,
        dailyLimit,
        products: structuredClone(day.products),
      };
    },

    /** @returns {number} ms until the quota day resets */
    msUntilReset() {
      return (24 * 3600 - pacific(now()).secondsIntoDay) * 1000;
    },

    /**
     * The delay before a poller's next poll: at least `baseMs`, and long enough that polls costing
     * `callsPerPoll` until the reset keep `reserveRatio` of the daily limit free for others.
     * @param {object} params
     * @param {string} params.product
     * @param {number} params.baseMs
     * @param {number} params.callsPerPoll
     * @param {number} [params.reserveRatio]
     * @returns {number}
     */
    pollDelayMs({ product, baseMs, callsPerPoll, reserveRatio = 0.3 }) {
      let available = dailyLimit * (1 - reserveRatio) - used(product);
      let untilReset = this.msUntilReset();
      if (available < callsPerPoll) return Math.max(baseMs, untilReset);
      return Math.max(baseMs, Math.ceil(untilReset / (available / callsPerPoll)));
    },
  };
}
