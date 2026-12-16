/** Warnings and errors of this browser tab, kept beside the backend lines of the Console panel. */

const LIMIT = 200;
const TEXT_LIMIT = 2048;

/** @typedef {{ t: string, level: string, source: string, text: string }} LogEntry */

/** @type {LogEntry[]} */
let entries = [];
let revision = 0;
let hooked = false;

export function hookBrowserConsole() {
  if (hooked || typeof window === 'undefined') return;
  hooked = true;
  for (let method of /** @type {const} */ ([
    'warn',
    'error',
  ])) {
    let original = console[method];
    console[method] = (...args) => {
      try {
        let text = args.map((arg) => (typeof arg === 'string' ? arg : (arg?.message || String(arg)))).join(' ').trim();
        if (text) {
          entries.push({
            t: new Date().toISOString(),
            level: method,
            source: 'browser',
            text: text.slice(0, TEXT_LIMIT),
          });
          if (entries.length > LIMIT) entries.splice(0, entries.length - LIMIT);
          revision += 1;
        }
      } catch { /* never break logging */ }
      return original.apply(console, args);
    };
  }
}

export function browserLog() {
  return {
    entries,
    revision,
  };
}

export function clearBrowserLog() {
  entries = [];
  revision += 1;
}
