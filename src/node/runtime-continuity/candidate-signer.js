// The process that signs a candidate. It is the only one that reads the signing key. It takes paths as arguments, needs
// no environment, writes candidate.sig and SHA256SUMS, and names every failure with a fixed text.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { fileSha256, sha256, validateCandidateManifest } from './desktop-candidate-manifest.js';
import { SigningKeyError, publicHalf, readSigningKey } from './signing-key.js';

export const SIGNER_REFUSALS = Object.freeze({
  usage: 'Use --directory <absolute candidate directory> --key <absolute key file> [--manifest-sha256 <expected hash>], or --check --key <absolute key file>. Repeat --outside <folder> for folders the key must not be in.',
  candidate_invalid: 'The candidate is incomplete, invalid, already signed, or its payload differs from the manifest.',
  manifest_differs: 'The manifest is not the one that was checked.',
});

class SignerError extends Error {
  /** @param {keyof typeof SIGNER_REFUSALS} code */
  constructor(code) {
    super(SIGNER_REFUSALS[code]);
    this.code = code;
  }
}

/** @param {string[]} args */
function optionsOf(args) {
  try {
    let { values } = parseArgs({
      args,
      options: {
        check: { type: 'boolean', default: false },
        directory: { type: 'string' },
        key: { type: 'string' },
        'manifest-sha256': { type: 'string' },
        outside: { type: 'string', multiple: true, default: [] },
      },
    });
    let paths = [values.key, ...values.outside, ...(values.check ? [] : [values.directory])];
    if (paths.every(item => item && path.isAbsolute(item)) && !(values.check && values.directory)) return values;
  } catch { /* the text of a parse error repeats the arguments */ }
  throw new SignerError('usage');
}

/** @param {string} dir @returns {Promise<{bytes: Buffer, digest: string}>} the exact manifest bytes, after the payload was compared */
async function readCandidate(dir) {
  try {
    let bytes = fs.readFileSync(path.join(dir, 'candidate.json'));
    let { payload } = validateCandidateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    let archive = path.join(dir, 'candidate.zip');
    let signed = ['candidate.sig', 'SHA256SUMS'].some(name => fs.existsSync(path.join(dir, name)));
    if (!signed && fs.lstatSync(archive).size === payload.bytes && await fileSha256(archive) === payload.sha256) {
      return { bytes, digest: payload.sha256 };
    }
  } catch { /* the parser repeats content of the manifest */ }
  throw new SignerError('candidate_invalid');
}

/**
 * @param {string[]} args
 * @returns {Promise<string>} what the program prints
 */
async function sign(args) {
  let { check, directory, key: keyFile, outside, 'manifest-sha256': expected } = optionsOf(args);
  if (check) return JSON.stringify({ fingerprint: publicHalf(readSigningKey(keyFile, { outside })).fingerprint });
  let dir = path.resolve(directory);
  let { bytes, digest } = await readCandidate(dir);
  if (expected !== undefined && sha256(bytes) !== expected) throw new SignerError('manifest_differs');
  let key = readSigningKey(keyFile, { outside: [dir, ...outside] });
  let line = `${crypto.sign(null, bytes, key).toString('base64')}\n`;
  fs.writeFileSync(path.join(dir, 'candidate.sig'), line, { flag: 'wx' });
  let checksums = [
    `${sha256(bytes)}  candidate.json`,
    `${sha256(line)}  candidate.sig`,
    `${digest}  candidate.zip`,
  ];
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${checksums.join('\n')}\n`, { flag: 'wx' });
  return 'Signed candidate and checksums written.';
}

/**
 * Run the signer as this process.
 * @param {string[]} [args]
 * @returns {Promise<void>}
 */
export async function runSigner(args = process.argv.slice(2)) {
  try {
    process.stdout.write(`${await sign(args)}\n`);
  } catch (error) {
    let known = error instanceof SigningKeyError || error instanceof SignerError;
    process.stderr.write(known ? `${error.message} (${error.code})\n` : 'The candidate was not signed. (signer_failed)\n');
    process.exitCode = 1;
  }
}

if (import.meta.main) await runSigner();
