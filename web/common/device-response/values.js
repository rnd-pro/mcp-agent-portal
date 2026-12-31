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
/** Shortest needle time: the spring of motion.js diverges below about 39 ms at the damping minimum. */
const MIN_NEEDLE_TIME_MS = 40;
/** Smallest needle damping; with MIN_NEEDLE_TIME_MS the needle settles on its goal at every frame time up to 100 ms. */
const MIN_NEEDLE_DAMPING = 0.3;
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
 * Lower bounds of the numeric values: `min` is inclusive, `above` is exclusive. Every other number must be at least 0.
 * The bound is named by its path, `name` or `name.key`.
 */
const BOUNDS = Object.freeze({
  'display.rise': { min: 0 },
  'display.fall': { min: 0 },
  'display.sweep': { min: 0 },
  'lamp.rise': { min: 0 },
  'lamp.fall': { min: 0 },
  'lamp.curve': { above: 0 },
  'indicator.rise': { min: 0 },
  'indicator.fall': { min: 0 },
  'indicator.curve': { above: 0 },
  'backlight.rise': { min: 0 },
  'backlight.fall': { min: 0 },
  'backlight.curve': { above: 0 },
  'press.down': { min: 0 },
  'press.up': { min: 0 },
  'latch': { min: 0 },
  'value': { min: 0 },
  'needle.time': { min: MIN_NEEDLE_TIME_MS },
  'needle.damping': { min: MIN_NEEDLE_DAMPING },
  'running.period': { min: MIN_CALM_PERIOD_MS },
  'running.depth': { min: 0 },
  'waiting.period': { min: MIN_CALM_PERIOD_MS },
  'waiting.depth': { min: 0 },
  'rate': { above: 0 },
});

/**
 * Merges the values a theme gives over the defaults, one level deep. Unknown names throw, so a misspelt value fails
 * when the theme starts instead of being ignored. Every number must be finite and within its bound.
 * @param {Record<string, unknown>} own
 * @returns {typeof DEFAULTS}
 */
export function responseOf(own = {}) {
  let unknown = Object.keys(own).filter((name) => !Object.hasOwn(DEFAULTS, name));
  if (unknown.length) throw new Error(`Unknown device response value: ${unknown.join(', ')}. Supported: ${Object.keys(DEFAULTS).join(', ')}.`);
  /** @type {any} */
  let merged = {};
  for (let [name, usual] of Object.entries(DEFAULTS)) {
    let given = Object.hasOwn(own, name) ? own[name] : undefined;
    if (typeof usual === 'object') merged[name] = groupOf(name, usual, given);
    else merged[name] = given === undefined ? usual : checkBound(name, given);
  }
  return merged;
}

/**
 * @param {string} name
 * @param {Record<string, number>} usual
 * @param {unknown} given
 * @returns {Record<string, number>}
 */
function groupOf(name, usual, given) {
  if (given === undefined) return { ...usual };
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    throw new Error(`Device response value "${name}" must be an object with ${Object.keys(usual).join(', ')}, got ${String(given)}.`);
  }
  let unknown = Object.keys(given).filter((key) => !Object.hasOwn(usual, key));
  if (unknown.length) {
    let supported = Object.keys(usual).map((key) => `${name}.${key}`).join(', ');
    throw new Error(`Unknown device response value: ${unknown.map((key) => `${name}.${key}`).join(', ')}. Supported: ${supported}.`);
  }
  /** @type {Record<string, number>} */
  let merged = {};
  for (let key of Object.keys(usual)) {
    let value = Object.hasOwn(given, key) ? given[key] : undefined;
    merged[key] = value === undefined ? usual[key] : checkBound(`${name}.${key}`, value);
  }
  return merged;
}

/**
 * @param {string} path
 * @param {unknown} value
 * @returns {number}
 */
function checkBound(path, value) {
  let bound = BOUNDS[/** @type {keyof typeof BOUNDS} */ (path)];
  let fits = Number.isFinite(value) && ('above' in bound ? /** @type {number} */ (value) > bound.above : /** @type {number} */ (value) >= bound.min);
  if (!fits) {
    let need = 'above' in bound ? `above ${bound.above}` : `at least ${bound.min}`;
    throw new Error(`Device response value "${path}" must be a finite number ${need}, got ${String(value)}.`);
  }
  return /** @type {number} */ (value);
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

/**
 * A knob or meter value: a finite number, held to 0 to 1.
 * @param {unknown} value
 * @returns {number}
 */
export function checkValue(value) {
  if (!Number.isFinite(value)) throw new Error(`A device value must be a finite number from 0 to 1, got ${String(value)}.`);
  return Math.min(1, Math.max(0, /** @type {number} */ (value)));
}
