/**
 * UTF-8 blocks of JSON.stringify(value, null, 2), built so that no single string or buffer holds the whole text.
 * Containers above JSON_NATIVE_DEPTH are walked piece by piece; a value at that depth (a record) is stringified natively.
 * @module
 */

const JSON_BLOCK_CHARS = 1 << 20;
const JSON_NATIVE_DEPTH = 2;

function jsonNormalize(value, key) {
  if (value !== null && value !== undefined && typeof value.toJSON === 'function') return value.toJSON(key);
  return value;
}

function jsonSkipped(value) {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function jsonIsContainer(value) {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  return !(value instanceof Number || value instanceof String || value instanceof Boolean);
}

function jsonIndent(text, depth) {
  return depth ? text.replaceAll('\n', '\n' + '  '.repeat(depth)) : text;
}

function* jsonObjectPieces(object, depth, stack) {
  let pad = '  '.repeat(depth + 1);
  let open = false;
  for (let key of Object.keys(object)) {
    let child = jsonNormalize(object[key], key);
    if (jsonSkipped(child)) continue;
    yield (open ? ',\n' : '{\n') + pad + JSON.stringify(key) + ': ';
    open = true;
    yield* jsonValuePieces(child, depth + 1, stack);
  }
  yield open ? '\n' + '  '.repeat(depth) + '}' : '{}';
}

function* jsonArrayPieces(array, depth, stack) {
  if (array.length === 0) {
    yield '[]';
    return;
  }
  let pad = '  '.repeat(depth + 1);
  for (let index = 0; index < array.length; index++) {
    let child = jsonNormalize(array[index], String(index));
    yield (index ? ',\n' : '[\n') + pad;
    if (jsonSkipped(child)) yield 'null';
    else yield* jsonValuePieces(child, depth + 1, stack);
  }
  yield '\n' + '  '.repeat(depth) + ']';
}

function* jsonValuePieces(value, depth, stack) {
  if (depth >= JSON_NATIVE_DEPTH || !jsonIsContainer(value)) {
    yield jsonIndent(JSON.stringify(value, null, 2), depth);
    return;
  }
  if (stack.has(value)) throw new TypeError('Converting circular structure to JSON');
  stack.add(value);
  yield* Array.isArray(value) ? jsonArrayPieces(value, depth, stack) : jsonObjectPieces(value, depth, stack);
  stack.delete(value);
}

/**
 * @param {any} value
 * @returns {Generator<Buffer>}
 */
export function* jsonBlocks(value) {
  let top = jsonNormalize(value, '');
  if (jsonSkipped(top)) throw new TypeError('value is not JSON serializable');
  let parts = [];
  let size = 0;
  for (let piece of jsonValuePieces(top, 0, new Set())) {
    parts.push(piece);
    size += piece.length;
    if (size >= JSON_BLOCK_CHARS) {
      yield Buffer.from(parts.join(''));
      parts = [];
      size = 0;
    }
  }
  if (parts.length) yield Buffer.from(parts.join(''));
}
