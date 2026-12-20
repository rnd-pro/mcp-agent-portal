// The one list of paths a card commit never carries: private evidence, secrets and key material, scratch
// and archive artifacts. The release probe (workflow-board-probes.js), the /commit gate and its documentation
// check all read it, so a path is classified the same way everywhere.

const PRIVATE_EVIDENCE_PREFIX = '.pilot-evidence/';

export const PRIVATE_EVIDENCE_PATTERNS = [
  /(^|\/)\.pilot-evidence\//,
  /(^|\/)planning\/evidence(\/|$)/,
  /(^|\/)\.private(\/|$)/,
  /\.log$/i,
  /(^|\/)screenshots?\//i,
];

export const HYGIENE_OFFENDER_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.|$)/,
  /(^|\/)(tmp|scratch|sandbox|\.scratch|\.tmp)(\/|$)/i,
  /\.(log|tmp|bak|orig|rej|swp|swo)$/i,
  /(^|\/)[^/]+\.(tar|tar\.gz|tgz|zip)$/i,
  /(^|\/)\.DS_Store$/,
];

/**
 * @param {string} file repo-relative path
 * @returns {boolean} true for evidence kept outside Git (the card evidence area)
 */
export function isPrivateEvidencePath(file) {
  return file.startsWith(PRIVATE_EVIDENCE_PREFIX) || PRIVATE_EVIDENCE_PATTERNS.some(re => re.test(file));
}

/**
 * @param {string} file repo-relative path
 * @returns {boolean} true for paths that must never be committed (evidence, secrets, scratch, archives)
 */
export function isCommitForbiddenPath(file) {
  return isPrivateEvidencePath(file) || HYGIENE_OFFENDER_PATTERNS.some(re => re.test(file));
}
