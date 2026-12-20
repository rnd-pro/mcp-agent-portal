import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * @param {string} relative
 * @returns {boolean}
 */
export function internalReport(relative) {
  let name = path.basename(relative);
  if (/^(?:licen[cs]e|copying|notice|copyright)(?:[._-]|$)/i.test(name)) return false;
  return /(?:^|\/)agent-pool-mcp\/docs\//i.test(relative) ||
    /(?:^|\/)(?:audits?|reports?)\//i.test(relative) && /\.(?:md|txt|json|html|pdf|csv)$/i.test(name) ||
    /(?:^|[-_.])(?:audit|report)s?(?:[-_.].*)?\.(?:md|txt|html|pdf|csv)$/i.test(name);
}

/**
 * @param {string} root
 * @param {string} target
 * @returns {Map<string, string>}
 */
export function builderPaths(root, target) {
  let home = os.homedir();
  let paths = new Map();
  for (let [dir, alias] of [
    [os.userInfo().homedir, '/builder'],
    [home, '/builder'],
    [os.tmpdir(), '/temp'],
    [process.env.CARGO_HOME || path.join(home, '.cargo'), '/cargo'],
    [process.env.RUSTUP_HOME || path.join(home, '.rustup'), '/rustup'],
    [root, '/source'],
    [target, '/target'],
  ]) {
    let absolute = path.resolve(dir);
    if (absolute === '/' || /[=\x00-\x1f]/.test(absolute)) throw new Error('Unsupported build directory.');
    paths.set(absolute, alias);
    if (fs.existsSync(absolute)) paths.set(fs.realpathSync(absolute), alias);
  }
  // rustc uses the last matching prefix.
  return new Map([...paths].sort(([a], [b]) => a.length - b.length));
}

/**
 * @param {Map<string, string>} paths
 * @returns {string}
 */
export function encodedRustFlags(paths) {
  let flags = process.env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ??
    (process.env.RUSTFLAGS || '').split(/\s+/);
  for (let [dir, alias] of paths) flags.push(`--remap-path-prefix=${dir}=${alias}`);
  return flags.filter(Boolean).join('\x1f');
}

/**
 * @param {Map<string, string>} paths
 * @param {string} [bundle]
 * @returns {(file: string) => Promise<void>}
 */
export function contentCheck(paths, bundle) {
  // Hosted runners share a home. Keep checking the specific checkout, tool and target paths.
  let variants = new Map();
  for (let [dir, alias] of paths) {
    if (['/tmp', '/private/tmp'].includes(dir)) continue;
    if (alias === '/builder' && path.basename(dir) === 'runner') continue;
    let prefix = alias === '/builder' ? dir + path.sep : dir;
    for (let value of [prefix, encodeURI(prefix), prefix.normalize('NFD')]) {
      variants.set(value, alias.slice(1));
    }
  }
  let needles = [...variants].reverse().map(([value, kind]) => ({ bytes: Buffer.from(value), kind }));
  let overlap = Math.max(1, ...needles.map(needle => needle.bytes.length)) - 1;
  return async file => {
    let tail = Buffer.alloc(0);
    for await (let chunk of fs.createReadStream(file)) {
      let bytes = Buffer.concat([tail, chunk]);
      let match = needles.find(needle => bytes.includes(needle.bytes));
      if (match) {
        let name = bundle && file.startsWith(bundle + path.sep) ? path.relative(bundle, file) : path.basename(file);
        throw new Error(`Builder path in desktop candidate (${match.kind}): ${JSON.stringify(name)}`);
      }
      tail = bytes.subarray(Math.max(0, bytes.length - overlap));
    }
  };
}

/**
 * @param {string} dir
 * @param {(file: string) => Promise<void>} check
 * @returns {Promise<void>}
 */
export async function checkTree(dir, check) {
  await visit(dir, dir, check);
}

/**
 * @param {string} root
 * @param {string} dir
 * @param {(file: string) => Promise<void>} check
 * @returns {Promise<void>}
 */
async function visit(root, dir, check) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid desktop bundle directory.');
  for (let name of fs.readdirSync(dir)) {
    if (name === '__MACOSX' || name === '.DS_Store' || name.startsWith('._')) {
      throw new Error('Unexpected desktop metadata.');
    }
    let file = path.join(dir, name);
    let stat = fs.lstatSync(file);
    if (stat.isDirectory()) await visit(root, file, check);
    else if (!stat.isFile()) throw new Error('Linked or special desktop bundle entry.');
    else if (internalReport(path.relative(root, file))) throw new Error('Internal report in desktop candidate.');
    else await check(file);
  }
}
