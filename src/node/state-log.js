import fs from 'node:fs';

export const LOG_READ_CHUNK = 1024 * 1024;
const LOG_WRITE_BATCH = 1024 * 1024;
const NEWLINE = Buffer.from('\n');
const LINE_FEED = 0x0a;

/**
 * Yields the lines of a write-ahead log one by one from fixed-size reads. Only whole lines are
 * yielded, so a multi-byte UTF-8 character split across two reads reaches the consumer intact.
 * An unterminated last line is yielded as it is. Open errors (including ENOENT) and read errors
 * propagate to the caller.
 * @param {string} file
 * @param {number} [chunkSize]
 * @returns {Generator<Buffer>}
 */
export function* readLogLines(file, chunkSize = LOG_READ_CHUNK) {
  let fd = fs.openSync(file, 'r');
  let chunk = Buffer.allocUnsafe(chunkSize);
  let pieces = [];
  try {
    for (;;) {
      let bytesRead = fs.readSync(fd, chunk, 0, chunkSize, null);
      if (bytesRead === 0) break;
      let data = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let end = data.indexOf(LINE_FEED, start); end !== -1; end = data.indexOf(LINE_FEED, start)) {
        pieces.push(data.subarray(start, end));
        yield Buffer.concat(pieces);
        pieces = [];
        start = end + 1;
      }
      if (start < bytesRead) pieces.push(Buffer.from(data.subarray(start)));
    }
    if (pieces.length > 0) yield Buffer.concat(pieces);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A usable log entry has a finite version and ops, each an object with string `op` and `path`. Anything else
 * is one damaged line, so an op that could not be applied never reaches the replay of the later entries.
 * A blank line, left by the newline that starts every batch, is not an entry and costs no parse.
 * @param {Buffer} bytes
 * @returns {{ v: number, ts?: number, source?: string, ops: object[], writer?: string, fence?: number } | null}
 */
export function parseLogEntry(bytes) {
  if (bytes.length === 0) return null;
  let entry;
  try {
    entry = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  if (!entry || typeof entry !== 'object' || !Number.isFinite(entry.v) || !Array.isArray(entry.ops)) return null;
  if (!entry.ops.every(isWellFormedOp)) return null;
  return entry;
}

/**
 * @param {unknown} op
 * @returns {boolean}
 */
function isWellFormedOp(op) {
  return !!op && typeof op === 'object' && typeof op.op === 'string' && typeof op.path === 'string';
}

/**
 * Writes the whole buffer; a short write is continued until every byte is on the descriptor.
 * @param {number} fd
 * @param {Buffer} buffer
 */
export function writeAllSync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    let written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written === 0) throw new Error(`no bytes written at offset ${offset} of ${buffer.length}`);
    offset += written;
  }
}

/**
 * Writes the whole buffer through an open handle; a short write is continued until every byte is written.
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {Buffer} buffer
 */
export async function writeAllAsync(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    let { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (bytesWritten === 0) throw new Error(`no bytes written at offset ${offset} of ${buffer.length}`);
    offset += bytesWritten;
  }
}

/**
 * Rewrites the log to hold only the entries newer than `version`. The new content is written to a
 * temporary file that is fsynced and then renamed over the log, so a crash leaves either the old or
 * the new log, never a truncated one. Damaged and older lines are not copied.
 * The caller must hold no append in flight and must have made the snapshot durable first.
 * `mayReplace` is asked once more right before the rename. When it answers false, the temporary file is
 * removed and the log is left as it was, because another writer owns the snapshot.
 * @param {string} walPath
 * @param {number} version
 * @param {() => boolean} mayReplace
 * @param {number} [chunkSize]
 * @returns {'replaced' | 'absent' | 'superseded'} absent: there is no log; superseded: mayReplace refused
 */
export function replaceLogKeepingNewerSync(walPath, version, mayReplace, chunkSize = LOG_READ_CHUNK) {
  let mode;
  try {
    mode = fs.statSync(walPath).mode & 0o777;
  } catch (err) {
    if (err.code === 'ENOENT') return 'absent';
    throw err;
  }
  let tmpPath = `${walPath}.compact.tmp`;
  let out = fs.openSync(tmpPath, 'w', mode);
  try {
    let pending = [];
    let pendingBytes = 0;
    let flush = () => {
      writeAllSync(out, Buffer.concat(pending, pendingBytes));
      pending = [];
      pendingBytes = 0;
    };
    for (let bytes of readLogLines(walPath, chunkSize)) {
      let entry = parseLogEntry(bytes);
      if (!entry || entry.v <= version) continue;
      pending.push(bytes, NEWLINE);
      pendingBytes += bytes.length + 1;
      if (pendingBytes >= LOG_WRITE_BATCH) flush();
    }
    flush();
    fs.fsyncSync(out);
  } catch (err) {
    fs.closeSync(out);
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  fs.closeSync(out);
  if (!mayReplace()) {
    fs.rmSync(tmpPath, { force: true });
    return 'superseded';
  }
  try {
    fs.renameSync(tmpPath, walPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  return 'replaced';
}
