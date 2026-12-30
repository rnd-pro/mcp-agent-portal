// The values a theme may give to the device-like responses, the states it may report and the part kinds it may use.
// Times are milliseconds until a change is 95 % done. A lamp curve of 1 is an LED, more than 1 is a filament.

/** @typedef {'available'|'selected'|'running'|'waiting'|'failed'|'paused'|'done'|'disabled'|'disconnected'} DeviceState */
/** @typedef {'indicator'|'backlight'|'key'|'knob'|'meter'} DevicePartKind */

export const STATES = Object.freeze(['available', 'selected', 'running', 'waiting', 'failed', 'paused', 'done', 'disabled', 'disconnected']);
export const PART_KINDS = Object.freeze(['indicator', 'backlight', 'key', 'knob', 'meter']);
/** Time in which a calm pattern eases in at its start and out at its end, so the light does not jump. */
export const CALM_EASE_MS = 600;
/** Shortest calm period, so a running or waiting light never flashes faster than three changes a second. */
export const MIN_CALM_PERIOD_MS = 1000;
/** Shortest time between two turns of a lamp; a lamp that changes again sooner waits and always ends in its true state. */
export const LIGHT_TURN_MS = 360;

/** States in which a lamp shines. Done, available, disabled and disconnected show no light of their own. */
export const SHINING_STATES = Object.freeze(new Set(['selected', 'running', 'waiting', 'failed', 'paused']));
/** States with a calm motion that goes on while a task runs or waits for a decision. */
export const CALM_STATES = Object.freeze(new Set(['running', 'waiting']));

export const DEFAULTS = {
  display: { rise: 110, fall: 300, sweep: 70 },
  lamp: { rise: 140, fall: 300, curve: 1.6 },
  indicator: { rise: 40, fall: 90, curve: 1 },
  backlight: { rise: 180, fall: 320, curve: 1 },
  press: { down: 100, up: 150 },
  latch: 170,
  value: 210,
  needle: { time: 420, damping: 0.8 },
  running: { period: 2800, depth: 0.3 },
  waiting: { period: 2200, depth: 0.45 },
  rate: 15,
};

/** The times that are written as custom properties on the theme root, for the theme's own CSS. */
export const CSS_TIMES = Object.freeze({
  'display-rise': (v) => v.display.rise,
  'lamp-rise': (v) => v.lamp.rise,
  'lamp-fall': (v) => v.lamp.fall,
  'indicator-rise': (v) => v.indicator.rise,
  'indicator-fall': (v) => v.indicator.fall,
  'backlight-rise': (v) => v.backlight.rise,
  'backlight-fall': (v) => v.backlight.fall,
  'press-down': (v) => v.press.down,
  'press-up': (v) => v.press.up,
  'latch': (v) => v.latch,
});

/**
 * Merges the values a theme gives over the defaults, one level deep. Unknown names throw, so a misspelt value fails
 * when the theme starts instead of being ignored.
 * @param {Record<string, unknown>} own
 * @returns {typeof DEFAULTS}
 */
export function responseOf(own = {}) {
  /** @type {Record<string, any>} */
  let given = own;
  let unknown = Object.keys(given).filter((name) => !(name in DEFAULTS));
  if (unknown.length) throw new Error(`Unknown device response value: ${unknown.join(', ')}. Supported: ${Object.keys(DEFAULTS).join(', ')}.`);
  /** @type {any} */
  let merged = Object.fromEntries(Object.entries(DEFAULTS).map(([name, usual]) => [
    name,
    typeof usual === 'object' ? { ...usual, ...given[name] } : given[name] ?? usual,
  ]));
  for (let state of ['running', 'waiting']) {
    let period = merged[state].period;
    if (!Number.isFinite(period) || period < MIN_CALM_PERIOD_MS) {
      throw new Error(`The ${state} period must be a finite number of at least ${MIN_CALM_PERIOD_MS} ms, got ${period}.`);
    }
  }
  return merged;
}

/**
 * @param {string} state
 * @returns {DeviceState}
 */
export function checkState(state) {
  if (!STATES.includes(state)) throw new Error(`Unknown device state "${state}". Supported: ${STATES.join(', ')}.`);
  return /** @type {DeviceState} */ (state);
}

/**
 * @param {string} kind
 * @returns {DevicePartKind}
 */
export function checkKind(kind) {
  if (!PART_KINDS.includes(kind)) throw new Error(`Unknown device part kind "${kind}". Supported: ${PART_KINDS.join(', ')}.`);
  return /** @type {DevicePartKind} */ (kind);
}
