import { persistUiValue, readUiValue } from '../common/ui-state.js';

const SAVE_DELAY_MS = 600;

/**
 * @param {unknown} value
 * @returns {value is {zoom: number, panX: number, panY: number}}
 */
function isViewport(value) {
  return Boolean(value)
    && typeof value === 'object'
    && [value.zoom, value.panX, value.panY].every(Number.isFinite)
    && value.zoom > 0;
}

/**
 * Remembers the viewport a person chose by panning or zooming, per graph view
 * (project, mode and route path). A remembered viewport replaces the automatic fit
 * when the view is built again, until an explicit Fit forgets it.
 */
export class GraphViewportMemory {
  /** @type {() => string} */
  #getKey;

  /** @type {ReturnType<typeof setTimeout>|null} */
  #timer = null;

  /** @param {() => string} getKey */
  constructor(getKey) {
    this.#getKey = getKey;
  }

  /** @returns {{zoom: number, panX: number, panY: number}|null} */
  read() {
    let key = this.#getKey();
    let value = readUiValue(statePath(key), key, null);
    return isViewport(value) ? value : null;
  }

  /** @param {{zoom: number, panX: number, panY: number}} viewport */
  save(viewport) {
    if (!isViewport(viewport)) return;
    let key = this.#getKey();
    let value = {
      zoom: viewport.zoom,
      panX: viewport.panX,
      panY: viewport.panY,
    };
    this.#cancel();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      persistUiValue(statePath(key), value, key);
    }, SAVE_DELAY_MS);
  }

  forget() {
    this.#cancel();
    let key = this.#getKey();
    if (readUiValue(statePath(key), key, null) !== null) {
      persistUiValue(statePath(key), null, key);
    }
  }

  #cancel() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}

/** @param {string} key */
function statePath(key) {
  return `ui/graphViewports/${encodeURIComponent(key)}`;
}
