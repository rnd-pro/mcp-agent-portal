// The publication of this backend with its real parts: the GitHub CLI, the signer process and the update right's steps.
import crypto from 'node:crypto';

import { operationHistory } from '../main-rights/operation-history.js';
import { publicationSteps } from '../main-rights/update-right.js';
import { currentBuildIdentity } from './build-identity.js';
import { createCandidateSigning } from './candidate-signing.js';
import { desktopTrustFingerprint, verifyCandidateSignature } from './desktop-candidate.js';
import { desktopUpdates } from './desktop-update-controller.js';
import { createDevelopmentGithub } from './development-github.js';
import { createDevelopmentPublication } from './development-publication.js';
import { publicHalf, signingKeyFile } from './signing-key.js';

function fingerprintOf(pem) {
  try {
    return publicHalf(crypto.createPublicKey(pem)).fingerprint;
  } catch {
    return null;
  }
}

/**
 * @param {object} options
 * @param {string} options.stateDir
 * @param {any} options.stateGraph
 * @param {string} options.projectRoot
 * @param {() => boolean} options.owns
 * @param {() => void} options.reportLast
 * @param {object} [parts] of the backend that a rehearsal replaces
 * @param {ReturnType<typeof createDevelopmentGithub>} [parts.github]
 * @param {string} [parts.keyFile]
 * @param {ReturnType<typeof createCandidateSigning>} [parts.signing]
 * @param {any} [parts.runtime] what the steps of the update right use
 * @param {() => boolean} [parts.managed]
 * @param {() => number} [parts.now]
 * @param {number} [parts.pollMs]
 */
export function createPublicationOf({ stateDir, stateGraph, projectRoot, owns, reportLast }, {
  github = createDevelopmentGithub(),
  keyFile = signingKeyFile(),
  runtime = { updates: desktopUpdates, operationHistory, commitOnMain: github.commitOnMain },
  signing = createCandidateSigning({ keyFile, outside: [projectRoot, stateDir] }),
  managed = () => process.env.PORTAL_DESKTOP_MANAGED === '1',
  now,
  pollMs,
} = {}) {
  return createDevelopmentPublication({
    stateDir,
    github,
    signing,
    steps: publicationSteps({ sg: stateGraph, runtime }),
    trustedKey: () => desktopTrustFingerprint(stateDir),
    fingerprintOf,
    verifySigned: directory => verifyCandidateSignature(stateDir, directory),
    installedVersion: () => currentBuildIdentity().version,
    managed,
    owns,
    reportLast,
    now,
    pollMs,
  });
}
