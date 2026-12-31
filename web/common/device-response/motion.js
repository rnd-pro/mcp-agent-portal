// One part of the equipment: a lamp, a key, a knob or a needle. Each step eases the part toward its goal in time, so a
// quick change ends in the true state and a late frame never overshoots. Only the calm pattern of running and waiting
// repeats by itself; everything else comes to rest.

import { CALM_STATES, CALM_EASE_MS, LIGHT_TURN_MS, SHINING_STATES } from './values.js';

/**
 * @typedef {object} PartRecord
 * @property {HTMLElement} el
 * @property {'indicator'|'backlight'|'key'|'knob'|'meter'} kind
 * @property {string} state
 * @property {boolean} lit accepted on/off of a key, an indicator or a backlight
 * @property {number} goal the value a knob or a meter goes to, 0 to 1
 * @property {boolean} held a pointer or a key is on this key now
 * @property {number} heat
 * @property {number} going how far the calm pattern is in (0 rest, 1 full pattern)
 * @property {string|null} calm the calm state whose pattern the part last showed
 * @property {number} press
 * @property {number} latch
 * @property {number} value
 * @property {number} speed
 * @property {number} light
 * @property {boolean} down the key is pressed down and travels until it reaches its stop
 * @property {boolean} shines the light the part shows toward; a lamp turns at most once in LIGHT_TURN_MS
 * @property {number} turnedAt the time of the last turn of the lamp, in ms; -Infinity before the first
 */

/** @returns {PartRecord} */
export function newPart(el, kind) {
  return {
    el,
    kind,
    state: 'available',
    lit: kind === 'indicator' || kind === 'backlight',
    goal: 0,
    held: false,
    heat: 0,
    going: 0,
    calm: null,
    press: 0,
    latch: 0,
    value: 0,
    speed: 0,
    light: 0,
    down: false,
    shines: false,
    turnedAt: -Infinity,
  };
}

/**
 * Moves `name` of `part` toward `goal`. `still` puts it there at once.
 * @returns {boolean} whether the value changed
 */
function glide(part, name, goal, time, dt, still) {
  let gap = goal - part[name];
  if (!gap) return false;
  part[name] = still || time <= 0 || Math.abs(gap) < 0.004 ? goal : part[name] + gap * (1 - Math.exp((-3 * dt) / time));
  return true;
}

/**
 * A needle on a spring, in small steps so that one late frame cannot make it swing too far.
 * @returns {boolean}
 */
function swing(part, { time, damping }, dt, still) {
  let gap = part.goal - part.value;
  if (!gap && !part.speed) return false;
  if (still || (Math.abs(gap) < 0.001 && Math.abs(part.speed) < 0.02)) {
    part.value = part.goal;
    part.speed = 0;
    return true;
  }
  let pull = 4000 / (damping * time);
  for (let left = dt / 1000; left > 0; left -= 0.004) {
    let step = Math.min(left, 0.004);
    part.speed += (pull * pull * (part.goal - part.value) - 2 * damping * pull * part.speed) * step;
    part.value += part.speed * step;
  }
  return true;
}

/**
 * The light a part should show now. A lamp follows its state, a key its accepted state and never its press; a key
 * that is disabled or disconnected shows no lamp, also when it was accepted before.
 * @param {PartRecord} part
 * @returns {boolean}
 */
function shouldShine(part) {
  if (part.kind === 'key') return part.lit && part.state !== 'disabled' && part.state !== 'disconnected';
  if (part.kind === 'backlight') return part.lit;
  if (part.kind === 'indicator') return part.lit && SHINING_STATES.has(part.state);
  return false;
}

/**
 * One step of one part.
 * @param {PartRecord} part
 * @param {ReturnType<typeof import('./values.js').responseOf>} response
 * @param {{ dt: number, now: number, still: boolean }} step
 * @returns {{ moving: boolean, going: boolean }} moving: a value changed; going: a calm pattern runs or eases out
 */
export function advance(part, response, { dt, now, still }) {
  let moving = false;
  let lamp = lampOf(part, response);
  let want = shouldShine(part);
  if (still) {
    part.shines = want;
    part.turnedAt = now;
  } else if (want !== part.shines) {
    if (now - part.turnedAt >= LIGHT_TURN_MS) {
      part.shines = want;
      part.turnedAt = now;
    }
    moving = true;
  }
  let heatTime = part.shines ? lamp.rise : lamp.fall;
  if (glide(part, 'heat', part.shines ? 1 : 0, heatTime, dt, still)) moving = true;

  if (part.kind === 'key') {
    if (part.down && !part.held && part.press > 0.85) part.down = false;
    if (part.held) part.down = true;
    if (glide(part, 'press', part.down ? 1 : 0, part.down ? response.press.down : response.press.up, dt, still)) moving = true;
    if (glide(part, 'latch', part.lit ? 1 : 0, response.latch, dt, still)) moving = true;
  }
  if (part.kind === 'meter') {
    if (swing(part, response.needle, dt, still)) moving = true;
  }
  if (part.kind === 'knob') {
    if (glide(part, 'value', part.goal, response.value, dt, still)) moving = true;
  }

  let calmNow = CALM_STATES.has(part.state);
  if (calmNow && part.going === 0) part.calm = part.state;
  let calmOn = calmNow && part.calm === part.state;
  if (glide(part, 'going', calmOn ? 1 : 0, CALM_EASE_MS, dt, still)) moving = true;
  let beat = 1;
  if (part.going > 0 && !still && part.calm) {
    let pattern = response[part.calm];
    beat = 1 - part.going * pattern.depth * (0.5 - 0.5 * Math.cos((2 * Math.PI * now) / pattern.period));
  }
  part.light = part.heat ** lamp.curve * beat;
  return { moving, going: part.going > 0 };
}

/**
 * @param {PartRecord} part
 * @param {ReturnType<typeof import('./values.js').responseOf>} response
 */
function lampOf(part, response) {
  if (part.kind === 'indicator') return response.indicator;
  if (part.kind === 'backlight') return response.backlight;
  return response.lamp;
}
