#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  fileSha256,
  sha256,
  validateCandidateManifest,
} from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';

// Run only on the offline signing host. The key is never copied into the candidate.
let args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== '--directory' || args[2] !== '--key' ||
  !path.isAbsolute(args[1]) || !path.isAbsolute(args[3])) {
  throw new Error('Use --directory <absolute candidate directory> --key <absolute offline key file>.');
}
let dir = fs.realpathSync(args[1]);
let keyPath = fs.realpathSync(args[3]);
if (keyPath === dir || keyPath.startsWith(dir + path.sep)) {
  throw new Error('The signing key must stay outside the candidate.');
}
let bytes = fs.readFileSync(path.join(dir, 'candidate.json'));
let manifest = validateCandidateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
let archive = path.join(dir, 'candidate.zip');
if (fs.lstatSync(archive).size !== manifest.payload.bytes || await fileSha256(archive) !== manifest.payload.sha256) {
  throw new Error('Candidate payload differs from the manifest.');
}
let key = crypto.createPrivateKey(fs.readFileSync(keyPath));
if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 signing key is required.');
let signature = crypto.sign(null, bytes, key).toString('base64');
fs.writeFileSync(path.join(dir, 'candidate.sig'), `${signature}\n`, { flag: 'wx' });
let checksums = [
  `${sha256(bytes)}  candidate.json`,
  `${sha256(Buffer.from(`${signature}\n`))}  candidate.sig`,
  `${manifest.payload.sha256}  candidate.zip`,
];
fs.writeFileSync(path.join(dir, 'SHA256SUMS'), checksums.join('\n') + '\n', { flag: 'wx' });
console.log('Signed candidate and checksums written.');
