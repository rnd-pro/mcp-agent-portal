// Starts the signer for the server, which never reads the key itself.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { RightRefusal } from '../main-rights/rights.js';
import { SIGNER_REFUSALS } from './candidate-signer.js';
import { SIGNING_KEY_REFUSALS } from './signing-key.js';

const SIGNER = fileURLToPath(new URL('./candidate-signer.js', import.meta.url));
const TIME_LIMIT_MS = 5 * 60_000;
const TEXTS = Object.freeze({ ...SIGNING_KEY_REFUSALS, ...SIGNER_REFUSALS });

/**
 * @param {string[]} args
 * @returns {Promise<string>} its output
 */
function runSigner(args) {
  return new Promise((resolve, reject) => {
    // An empty environment: no token or setting of the Portal reaches the process that reads the key.
    execFile(process.execPath, [SIGNER, ...args], { env: {}, timeout: TIME_LIMIT_MS }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      let code = /\(([a-z_]+)\)\s*$/.exec(stderr)?.[1];
      reject(code && Object.hasOwn(TEXTS, code)
        ? new RightRefusal(code, TEXTS[code])
        : new RightRefusal('signer_failed', 'The signer ended without a signature.'));
    });
  });
}

/**
 * @param {{keyFile: string, outside: string[]}} options
 * @returns {{fingerprint: () => Promise<string>, sign: (directory: string, manifestSha256: string) => Promise<void>}}
 */
export function createCandidateSigning({ keyFile, outside }) {
  let common = ['--key', keyFile, ...outside.flatMap(folder => ['--outside', folder])];
  return {
    /** The fingerprint of the public half; a key that is missing or not safe refuses. */
    async fingerprint() {
      return JSON.parse(await runSigner(['--check', ...common])).fingerprint;
    },
    /** Writes candidate.sig and SHA256SUMS into the folder, for the manifest with this hash only. */
    async sign(directory, manifestSha256) {
      await runSigner(['--directory', directory, '--manifest-sha256', manifestSha256, ...common]);
    },
  };
}
