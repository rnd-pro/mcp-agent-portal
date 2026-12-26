// Finds text that was typed but not saved or sent, before the interface is left. The tracker records a digest of a
// text field's value before its first edit; the typed text itself is never stored, shown or logged. Fields whose text
// the Portal keeps by itself carry the data-keeps-text attribute at their owner, and search fields are not counted.
const KEEP_ATTRIBUTE = 'data-keeps-text';
const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'email', 'url', 'tel']);

/**
 * @param {string} text
 * @returns {number}
 */
function digest(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * @param {any} field
 * @returns {string}
 */
function valueOf(field) {
  return field.isContentEditable ? field.textContent ?? '' : field.value ?? '';
}

/**
 * @param {any} field
 * @returns {boolean}
 */
export function isCountedTextField(field) {
  if (!field || field.hasAttribute?.(KEEP_ATTRIBUTE)) return false;
  if (field.isContentEditable) return true;
  if (field.tagName === 'TEXTAREA') return true;
  if (field.tagName !== 'INPUT') return false;
  if (field.getAttribute?.('role') === 'searchbox') return false;
  return TEXT_INPUT_TYPES.has(String(field.type ?? '').toLowerCase());
}

/**
 * True when the node is inside the scope, also across shadow boundaries (the host of each shadow root is climbed).
 * @param {any} scope
 * @param {any} node
 * @returns {boolean}
 */
export function isInsideScope(scope, node) {
  let current = node;
  while (current) {
    if (scope?.contains?.(current)) return true;
    current = current.getRootNode?.()?.host ?? null;
  }
  return false;
}

/**
 * @returns {{ record: (field: any) => void, unsavedFields: (scope: any) => any[] }}
 */
export function createTextEditTracker() {
  let baselines = new Map();
  return {
    record(field) {
      if (!isCountedTextField(field) || baselines.has(field)) return;
      baselines.set(field, digest(valueOf(field)));
    },
    unsavedFields(scope) {
      let found = [];
      for (let [field, before] of baselines) {
        let text = field.isConnected ? valueOf(field) : '';
        let changed = text !== '' && digest(text) !== before;
        if (!changed) {
          baselines.delete(field);
          continue;
        }
        if (isInsideScope(scope, field) && isCountedTextField(field)) found.push(field);
      }
      return found;
    },
  };
}

const tracker = createTextEditTracker();

/**
 * Records the field before its first edit. Installed once, in the capture phase, before any theme code loads.
 * @param {Document} doc
 * @returns {void}
 */
export function installTextEditTracking(doc = document) {
  doc.addEventListener('beforeinput', (event) => {
    let target = event.composedPath()[0];
    tracker.record(target);
  }, { capture: true });
}

/**
 * @param {any} scope the interface about to be left
 * @returns {any[]} connected, changed, counted text fields inside the scope; empty when nothing would be lost
 */
export function unsavedTextFields(scope) {
  return tracker.unsavedFields(scope);
}
