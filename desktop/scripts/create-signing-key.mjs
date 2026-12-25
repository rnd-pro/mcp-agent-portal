#!/usr/bin/env node
// Makes the signing pair of this Mac once and prints the public half only. An existing key is never replaced.
import path from 'node:path';

import { createSigningKey, signingKeyFile, SigningKeyError } from '../../src/node/runtime-continuity/signing-key.js';

let args = process.argv.slice(2);
let file = args.length ? args[1] : signingKeyFile();
if (args.length && (args.length !== 2 || args[0] !== '--key' || !path.isAbsolute(file))) {
  process.stderr.write('Use no argument for the place the Portal reads, or --key <absolute new key file>.\n');
  process.exit(64);
}
try {
  let { pem, fingerprint } = createSigningKey(file);
  process.stdout.write(`${pem}\nSHA-256 fingerprint of the public key: ${fingerprint}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof SigningKeyError ? error.message : 'The signing key was not made.'}\n`);
  process.exitCode = 1;
}
