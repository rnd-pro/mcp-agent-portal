import crypto from 'node:crypto';

import { readVaultFile } from '../ops/vault-file.js';
import { GoogleAuthRequiredError, TOKEN_URI } from './google-account.js';

const ASSERTION_LIFETIME_S = 3600;
const REFRESH_MARGIN_MS = 60_000;
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/**
 * Settings of the service-account method (`plugins["google-workspace"].auth`).
 * @typedef {object} ServiceAccountAuthConfig
 * @property {'service-account'} type
 * @property {import('../ops/vault-file.js').VaultFileSource} vault where the key file is
 */

export class ServiceAccountModeError extends Error {
  constructor() {
    super('Google Workspace uses a service account from vault; there is no OAuth client or browser sign-in to manage.');
    this.code = 'service_account';
  }
}

/**
 * The parts of a service-account key file the token grant needs. The PEM text is parsed into a KeyObject and
 * the file bytes are zeroed; errors never quote the content.
 * @param {Buffer} content the key file (JSON)
 * @returns {{ clientEmail: string, privateKey: crypto.KeyObject }}
 */
export function parseServiceAccountKey(content) {
  let key = null;
  try {
    key = JSON.parse(content.toString('utf8'));
  } catch {
    key = null;
  } finally {
    content.fill(0);
  }
  if (key?.type !== 'service_account' || typeof key.client_email !== 'string' || typeof key.private_key !== 'string') {
    throw new GoogleAuthRequiredError('The vault file is not a Google service-account key.', 'key_invalid');
  }
  try {
    return {
      clientEmail: key.client_email,
      privateKey: crypto.createPrivateKey(key.private_key),
    };
  } catch {
    throw new GoogleAuthRequiredError('The private key in the service-account file cannot be read.', 'key_invalid');
  }
}

/**
 * A signed JWT for the OAuth 2.0 JWT bearer grant (RFC 7523), as Google's token endpoint expects it.
 * @param {object} params
 * @param {string} params.clientEmail
 * @param {crypto.KeyObject} params.privateKey
 * @param {string[]} params.scopes
 * @param {number} params.issuedAt seconds since the epoch
 * @returns {string}
 */
export function signServiceAccountAssertion({ clientEmail, privateKey, scopes, issuedAt }) {
  let encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  let unsigned = `${encode({
    alg: 'RS256',
    typ: 'JWT',
  })}.${encode({
    iss: clientEmail,
    scope: scopes.join(' '),
    aud: TOKEN_URI,
    iat: issuedAt,
    exp: issuedAt + ASSERTION_LIFETIME_S,
  })}`;
  let signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

/**
 * The installation's Google identity as a service account whose key lives in rnd-pro/vault: no OAuth client and
 * no browser sign-in. The key file is decrypted with `vault read` into memory once per process and kept only as
 * a KeyObject; access tokens come from the JWT bearer grant for the scopes the permissions need, are cached in
 * memory and minted again before they expire. Nothing is written to disk. A refused key or a vault failure marks
 * the account lost (the status and the task queue report it); the next token request, or a reconnect from
 * Settings or the notice, reads vault again.
 * Same surface as `createGoogleAccount` for the workspace service and the settings routes.
 * @param {object} options
 * @param {import('../ops/vault-file.js').VaultFileSource} options.vault
 * @param {() => string[]} options.scopes scopes the current permissions need
 * @param {(source: import('../ops/vault-file.js').VaultFileSource) => Promise<Buffer>} [options.readFile]
 * @param {typeof fetch} [options.fetch]
 * @param {() => number} [options.now]
 */
export function createServiceAccount(options) {
  let { vault, scopes } = options;
  let readFile = options.readFile ?? readVaultFile;
  let fetchImpl = options.fetch ?? globalThis.fetch;
  let now = options.now ?? Date.now;
  /** @type {{ clientEmail: string, privateKey: crypto.KeyObject } | null} */
  let credentials = null;
  let clientEmail = null;
  /** @type {{ accessToken: string, expiresAt: number, scopes: string } | null} */
  let session = null;
  let minting = null;
  let lostReason = null;

  function lose(error) {
    if (error?.code === 'google_auth_required') {
      lostReason = error.reason;
      session = null;
    }
    throw error;
  }

  async function loadCredentials() {
    if (credentials) return credentials;
    let content;
    try {
      content = await readFile(vault);
    } catch (error) {
      throw new GoogleAuthRequiredError(`The Google service-account key could not be read from vault (${error.message})`, 'vault_unavailable');
    }
    credentials = parseServiceAccountKey(content);
    clientEmail = credentials.clientEmail;
    return credentials;
  }

  async function mint() {
    let { clientEmail: email, privateKey } = await loadCredentials();
    let requested = scopes();
    let response = await fetchImpl(TOKEN_URI, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: JWT_BEARER_GRANT,
        assertion: signServiceAccountAssertion({
          clientEmail: email,
          privateKey,
          scopes: requested,
          issuedAt: Math.floor(now() / 1000),
        }),
      }),
    });
    let body = await response.json().catch(() => ({}));
    if (response.status === 400 || response.status === 401) {
      // A deleted or disabled key: read vault again next time, it may hold a replacement.
      credentials = null;
      let detail = [
        body.error,
        body.error_description,
      ].filter(Boolean).join(': ');
      throw new GoogleAuthRequiredError(`Google refused the service-account key (${detail || response.status}).`, 'key_refused');
    }
    if (!response.ok || typeof body.access_token !== 'string') {
      throw new Error(`Google token request failed (${response.status} ${body.error ?? ''}).`);
    }
    session = {
      accessToken: body.access_token,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
      scopes: requested.join(' '),
    };
    lostReason = null;
    return session.accessToken;
  }

  return {
    method: /** @type {const} */ ('service-account'),

    status() {
      let signedIn = Boolean(session) && !lostReason;
      return {
        method: 'service-account',
        clientConfigured: true,
        clientType: null,
        clientId: null,
        signedIn,
        account: clientEmail,
        scopes: signedIn ? session.scopes.split(' ').filter(Boolean) : [],
        secretStorage: 'vault',
        vault: {
          project: vault.project,
          path: vault.path,
        },
        lostReason,
      };
    },

    /**
     * A valid access token for the scopes the permissions need, minted again when it is about to expire or the
     * permissions changed.
     * @param {{ forceRefresh?: boolean }} [options]
     * @returns {Promise<string>}
     */
    async getAccessToken({ forceRefresh = false } = {}) {
      let fresh = session && session.expiresAt - REFRESH_MARGIN_MS > now() && session.scopes === scopes().join(' ');
      if (!forceRefresh && fresh) return session.accessToken;
      minting ??= mint().catch(lose).finally(() => {
        minting = null;
      });
      return minting;
    },

    /**
     * Read the key from vault again and mint a token: the reconnect behind Settings and the loss notice
     * (the same route as the OAuth sign-in, without a browser).
     * @returns {Promise<{ url: null, completion: Promise<{ account: string | null, scopes: string[] }> }>}
     */
    async startAuthorization() {
      credentials = null;
      let completion = this.getAccessToken({
        forceRefresh: true,
      }).then(() => ({
        account: clientEmail,
        scopes: scopes(),
      }));
      return {
        url: null,
        completion,
      };
    },

    /** Forget the in-memory token; the next request mints a new one. */
    async signOut() {
      session = null;
    },

    importClient() {
      throw new ServiceAccountModeError();
    },

    async removeClient() {
      throw new ServiceAccountModeError();
    },

    importLegacy() {
      return false;
    },
  };
}
