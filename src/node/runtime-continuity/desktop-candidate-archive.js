import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const APP = 'Agent Portal.app';
const MAX_DIRECTORY = 64 * 1024 * 1024;
const MAX_EXPANDED = 8 * 1024 ** 3;

/** @param {string} name */
function safeName(name) {
  let parts = name.replace(/\/$/, '').split('/');
  return parts[0] === APP && parts.every(part =>
    part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f]/.test(part));
}

function readAt(fd, size, offset) {
  let buffer = Buffer.alloc(size);
  if (fs.readSync(fd, buffer, 0, size, offset) !== size) throw new Error('Truncated desktop archive.');
  return buffer;
}

function zipNumber(buffer, offset) {
  let value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Desktop ZIP exceeds limits.');
  return Number(value);
}

/**
 * Read the ZIP directory without accepting links, alternate paths or encryption.
 * @param {string} archive
 */
function entriesOf(archive) {
  let fd = fs.openSync(archive, 'r');
  try {
    let size = fs.fstatSync(fd).size;
    let tailSize = Math.min(size, 65557);
    let tail = readAt(fd, tailSize, size - tailSize);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        end = i;
        break;
      }
    }
    if (end < 0 || tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6)) {
      throw new Error('Invalid desktop ZIP directory.');
    }
    let count = tail.readUInt16LE(end + 10);
    let length = tail.readUInt32LE(end + 12);
    let offset = tail.readUInt32LE(end + 16);
    let endOffset = size - tailSize + end;
    if (count === 0xffff || length === 0xffffffff || offset === 0xffffffff) {
      if (endOffset < 20) throw new Error('Invalid desktop ZIP64 locator.');
      let locator = readAt(fd, 20, endOffset - 20);
      if (locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) ||
        locator.readUInt32LE(16) !== 1) throw new Error('Invalid desktop ZIP64 locator.');
      let recordOffset = zipNumber(locator, 8);
      let record = readAt(fd, 56, recordOffset);
      if (record.readUInt32LE(0) !== 0x06064b50 || zipNumber(record, 4) !== 44 ||
        record.readUInt32LE(16) || record.readUInt32LE(20) || recordOffset + 56 !== endOffset - 20) {
        throw new Error('Invalid desktop ZIP64 directory.');
      }
      count = zipNumber(record, 32);
      if (zipNumber(record, 24) !== count) throw new Error('Split desktop ZIP is unsupported.');
      length = zipNumber(record, 40);
      offset = zipNumber(record, 48);
      endOffset = recordOffset;
    } else if (tail.readUInt16LE(end + 8) !== count) {
      throw new Error('Split desktop ZIP is unsupported.');
    }
    if (!count || count > 300000 || length > MAX_DIRECTORY || offset + length !== endOffset) {
      throw new Error('Unsupported desktop ZIP.');
    }
    let directory = readAt(fd, length, offset);
    let entries = [];
    let names = new Set();
    let total = 0;
    let cursor = 0;
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > length || directory.readUInt32LE(cursor) !== 0x02014b50) {
        throw new Error('Invalid desktop ZIP entry.');
      }
      let flags = directory.readUInt16LE(cursor + 8);
      let method = directory.readUInt16LE(cursor + 10);
      let compressed = directory.readUInt32LE(cursor + 20);
      let size = directory.readUInt32LE(cursor + 24);
      let nameSize = directory.readUInt16LE(cursor + 28);
      let extraSize = directory.readUInt16LE(cursor + 30);
      let commentSize = directory.readUInt16LE(cursor + 32);
      let mode = directory.readUInt32LE(cursor + 38) >>> 16;
      let local = directory.readUInt32LE(cursor + 42);
      let next = cursor + 46 + nameSize + extraSize + commentSize;
      let allowedFlags = method === 8 ? 0x80e : 0x808;
      if (next > length || flags & ~allowedFlags || ![0, 8].includes(method) ||
        [compressed, size, local].includes(0xffffffff)) {
        throw new Error('Unsupported desktop ZIP entry.');
      }
      let raw = directory.subarray(cursor + 46, cursor + 46 + nameSize);
      let name = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      let key = name.replace(/\/$/, '').normalize('NFD').toLowerCase();
      let directoryEntry = name.endsWith('/');
      let kind = mode & 0xf000;
      if (!safeName(name) || names.has(key) || (kind && kind !== (directoryEntry ? 0x4000 : 0x8000)) ||
        (directoryEntry && size) || (mode & 0o7000)) throw new Error('Unsafe desktop ZIP path or mode.');
      names.add(key);
      total += size;
      if (total > MAX_EXPANDED || local + 30 > offset) throw new Error('Desktop ZIP exceeds limits.');
      let header = readAt(fd, 30, local);
      if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== flags ||
        header.readUInt16LE(8) !== method || header.readUInt16LE(26) !== nameSize ||
        !readAt(fd, nameSize, local + 30).equals(raw)) throw new Error('Inconsistent desktop ZIP entry.');
      let start = local + 30 + nameSize + header.readUInt16LE(28);
      if (start + compressed > offset) throw new Error('Invalid desktop ZIP data range.');
      entries.push({ name: name.replace(/\/$/, ''), directory: directoryEntry, method, compressed, size, start, mode });
      cursor = next;
    }
    if (cursor !== length) throw new Error('Unexpected desktop ZIP directory data.');
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reject archives the desktop installer cannot extract before signing them.
 * @param {string} archive
 * @returns {void}
 */
export function validateDesktopArchive(archive) {
  let entries = entriesOf(archive);
  for (let file of ['Contents/Info.plist', 'Contents/Resources/runtime/agent-portal/release.json']) {
    if (!entries.some(entry => !entry.directory && entry.name === `${APP}/${file}`)) {
      throw new Error(`Desktop archive is missing ${file}.`);
    }
  }
}

/** @param {string} archive @param {object} entry @param {import('node:stream').Writable} output */
async function readEntry(archive, entry, output) {
  let bytes = 0;
  let limit = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      callback(bytes > entry.size ? new Error('Desktop ZIP entry exceeds its size.') : null, chunk);
    },
  });
  let input = entry.compressed ? fs.createReadStream(archive, {
    start: entry.start,
    end: entry.start + entry.compressed - 1,
  }) : Readable.from([]);
  let streams = entry.method === 8 ? [input, zlib.createInflateRaw(), limit, output] : [input, limit, output];
  await pipeline(streams);
  if (bytes !== entry.size) throw new Error('Desktop ZIP entry has the wrong size.');
}

/**
 * Extract into a newly created private directory. Only regular files and directories are created.
 * @param {string} archive
 * @param {string} destination
 * @returns {Promise<void>}
 */
export async function extractDesktopArchive(archive, destination) {
  for (let entry of entriesOf(archive)) {
    let target = path.join(destination, entry.name);
    if (entry.directory) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await readEntry(archive, entry, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
    fs.chmodSync(target, entry.mode & 0o111 ? 0o755 : 0o644);
  }
}

/**
 * Compare every extracted file with the authenticated archive and reject extra files and links.
 * @param {string} archive
 * @param {string} destination
 * @returns {Promise<void>}
 */
export async function verifyDesktopTree(archive, destination) {
  let entries = entriesOf(archive);
  let expected = new Map(entries.map(entry => [entry.name, entry]));
  let directories = new Set();
  let seenDirectories = new Set();
  for (let entry of entries) {
    let parent = path.posix.dirname(entry.name);
    while (parent !== '.') {
      directories.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  let files = new Set();
  function visit(dir, relative) {
    for (let name of fs.readdirSync(dir)) {
      let rel = relative ? `${relative}/${name}` : name;
      let file = path.join(dir, name);
      let stat = fs.lstatSync(file);
      let entry = expected.get(rel);
      if (stat.isDirectory()) {
        if (entry && !entry.directory) throw new Error('Desktop tree type mismatch.');
        if (!entry && !directories.has(rel)) {
          throw new Error('Unexpected desktop directory.');
        }
        seenDirectories.add(rel);
        visit(file, rel);
      } else {
        if (!stat.isFile() || !entry || entry.directory || stat.size !== entry.size ||
          Boolean(stat.mode & 0o111) !== Boolean(entry.mode & 0o111)) throw new Error('Desktop tree mismatch.');
        files.add(rel);
      }
    }
  }
  if (!fs.lstatSync(destination).isDirectory()) throw new Error('Invalid desktop tree.');
  visit(destination, '');
  for (let entry of entries) {
    if (entry.directory) {
      if (!seenDirectories.has(entry.name)) throw new Error('Desktop tree is incomplete.');
      continue;
    }
    if (!files.has(entry.name)) throw new Error('Desktop tree is incomplete.');
    let hash = crypto.createHash('sha256');
    await readEntry(archive, entry, new Writable({
      write(chunk, encoding, callback) {
        hash.update(chunk);
        callback();
      },
    }));
    let actual = crypto.createHash('sha256');
    for await (let chunk of fs.createReadStream(path.join(destination, entry.name))) actual.update(chunk);
    if (hash.digest('hex') !== actual.digest('hex')) throw new Error('Desktop tree content mismatch.');
  }
}
