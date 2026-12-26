// Switching a look through the Portal's own cascade theme widget. No second theme store: the widget's state
// and its storage are the only ones. "Go back" keeps the complete state from before the last switch, in memory.

import {
  readCascadeThemeScopeState,
  resolveCascadeThemeVariantState,
} from 'symbiote-ui/themes/Theme.js';
import { INTERFACE_APPLY_TYPE } from './interface-theme-gallery.js';

const CASCADE_MODES = Object.freeze(['dark', 'light']);

let previous = null;

/**
 * @param {any} widget
 * @returns {Record<string, any>}
 */
function storedState(widget) {
  return readCascadeThemeScopeState({ storageKey: widget.storageKey }, { defaultState: widget.defaultState });
}

/**
 * @param {any} widget
 * @returns {Record<string, any>}
 */
function snapshotOf(widget) {
  return { ...widget.state, register: storedState(widget).register };
}

/**
 * @param {any} widget
 * @returns {string|null}
 */
function paintedVariant(widget) {
  let doc = widget.ownerDocument;
  let target = (widget.targetSelector && doc.querySelector(widget.targetSelector)) || doc.documentElement;
  return target.getAttribute('data-cascade-theme-variant');
}

/**
 * @param {any} widget
 * @param {string} variant
 * @param {string} mode
 * @returns {Record<string, any>}
 */
function lookState(widget, variant, mode) {
  return variant === 'default'
    ? { ...widget.defaultState, themeVariant: variant, mode, register: '' }
    : { ...resolveCascadeThemeVariantState(variant, { mode }), register: '' };
}

/**
 * @param {any} widget
 * @param {string} variant
 * @param {string} mode
 */
function confirmLook(widget, variant, mode) {
  let state = widget.state;
  let stored = storedState(widget);
  let saved = Object.keys(state).every((key) => JSON.stringify(state[key]) === JSON.stringify(stored[key]));
  if (state.themeVariant !== variant || state.mode !== mode || !saved || stored.register !== ''
    || paintedVariant(widget) !== variant) {
    throw new Error('switch-not-confirmed');
  }
}

/**
 * @param {Record<string, any>} entry
 * @param {any} widget
 * @param {string|null} mode
 */
function applyCascadeLook(entry, widget, mode) {
  let variant = entry.apply.variant;
  if (typeof variant !== 'string' || !/^[a-z]+$/.test(variant)) throw new Error('unknown-variant');
  let current = widget.state;
  let wanted = mode ?? (entry.colourModes?.includes(current.mode) ? current.mode : entry.colourModes?.[0]);
  if (!CASCADE_MODES.includes(wanted) || !entry.colourModes?.includes(wanted)) throw new Error('unknown-mode');
  widget.setState(lookState(widget, variant, wanted));
  confirmLook(widget, variant, wanted);
}

/**
 * @param {any} widget
 * @param {Record<string, any>} snapshot
 * @param {unknown} error
 * @returns {never}
 */
function restoreAndRethrow(widget, snapshot, error) {
  widget.setState(snapshot);
  throw error;
}

const APPLY_HANDLERS = Object.freeze({
  cascade: applyCascadeLook,
});

/**
 * A look is usable only when the Portal marks it available and it has a handler. Folder records never get this state.
 * An interface entry is usable only when the Portal's status of its installed pack is available; its switch is
 * asynchronous and runs through switchToInterfaceEntry in interface-theme-gallery-actions.js, never through switchLook.
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
export function canApply(entry) {
  if (entry?.state !== 'available' || entry.internal === true) return false;
  if (entry.apply?.type === INTERFACE_APPLY_TYPE) return entry.kind === 'interface';
  return typeof APPLY_HANDLERS[entry.apply?.type] === 'function';
}

/**
 * Switch to a usable look. On any failure the previous state is restored before the error is thrown.
 * @param {Record<string, any>} entry
 * @param {any} widget
 * @param {string|null} [mode]
 * @returns {void}
 */
export function switchLook(entry, widget, mode = null) {
  if (!canApply(entry) || entry.apply.type === INTERFACE_APPLY_TYPE) throw new Error('look-not-available');
  let before = snapshotOf(widget);
  try {
    APPLY_HANDLERS[entry.apply.type](entry, widget, mode);
  } catch (error) {
    restoreAndRethrow(widget, before, error);
  }
  previous = { widget, snapshot: before };
}

/**
 * The look and mode that "Go back" would restore, or null when nothing is remembered.
 * @returns {{ variant: string, mode: string } | null}
 */
export function rememberedLook() {
  if (!previous) return null;
  return { variant: previous.snapshot.themeVariant, mode: previous.snapshot.mode };
}

/** Drops the remembered state; the current look stays. */
export function forgetLook() {
  previous = null;
}

/**
 * Restore the complete state from before the last switch, including adjusted colours.
 * @param {any} widget
 * @returns {boolean} false when there is nothing to go back to
 */
export function goBack(widget) {
  if (!previous) return false;
  widget.setState(previous.snapshot);
  previous = null;
  return true;
}
