import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { writeJsonAtomic } from '../ops/file-lock.js';
import { createSecretStore } from '../ops/secret-store.js';
import { parseOAuthClient } from './oauth-client-config.js';
import { IDENTITY_SCOPES } from './permissions.js';

const AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const REVOKE_URI = 'https://oauth2.googleapis.com/revoke';
const REFRESH_MARGIN_MS = 60_000;
const CLIENT_SECRET_KEY = 'google-client-secret';
const REFRESH_TOKEN_KEY = 'google-refresh-token';
const PRIVATE_FILE = {
  mode: 0o600,
  dirMode: 0o700,
};

export class GoogleAuthRequiredError extends Error {
  /**
   * @param {string} message
   * @param {string} [reason] `no_client`, `signed_out`, `expired`, `token_refused`; with a service account
   *   `vault_unavailable`, `key_invalid`, `key_refused`
   */
  constructor(message, reason = 'signed_out') {
    super(message);
    this.code = 'google_auth_required';
    this.reason = reason;
  }
}

/**
 * @typedef {object} GoogleAccountStatus
 * @property {'oauth' | 'service-account'} method how the installation authenticates to Google
 * @property {boolean} clientConfigured
 * @property {'desktop' | 'web' | null} clientType
 * @property {string | null} clientId
 * @property {boolean} signedIn a refresh token is stored
 * @property {string | null} account email the token acts as
 * @property {string[]} scopes granted scopes
 * @property {'keychain' | 'file' | 'vault'} secretStorage
 * @property {string | null} lostReason why the last sign-in stopped working (`expired`), until the next sign-in
 * @property {{ project: string, path: string }} [vault] where a service account's key is kept
 */

/**
 * Open a URL in the system browser.
 * @param {string} url
 */
export function openInBrowser(url) {
  let commands = {
    darwin: ['open', [url]],
    win32: ['rundll32', ['url.dll,FileProtocolHandler', url]],
  };
  let [command, args] = commands[process.platform] ?? ['xdg-open', [url]];
  let child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', error => console.error(`[google-workspace] could not open the browser: ${error.message}`));
  child.unref();
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function emailFromIdToken(idToken) {
  try {
    let payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email : null;
  } catch {
    return null;
  }
}

/**
 * The installation's one Google account: its OAuth client (imported by the user), the sign-in (installed-app
 * flow: system browser, loopback redirect, PKCE S256) and access tokens. The client secret and the refresh token
 * live in the secret store (macOS Keychain); the client id, account email and granted scopes in `<dir>`.
 * @param {object} options
 * @param {string} options.dir app-owned folder (`<portal state>/google-workspace`)
 * @param {import('../ops/secret-store.js').SecretStore} [options.secrets]
 * @param {typeof fetch} [options.fetch]
 * @param {() => number} [options.now]
 */
export function createGoogleAccount(options) {
  let { dir } = options;
  let secrets = options.secrets ?? createSecretStore({
    dir,
  });
  let fetchImpl = options.fetch ?? globalThis.fetch;
  let now = options.now ?? Date.now;
  let clientPath = path.join(dir, 'client.json');
  let accountPath = path.join(dir, 'account.json');
  let session = null;
  let refreshing = null;
  let lostReason = null;

  function readClient() {
    let client = readJson(clientPath);
    let clientSecret = client ? secrets.get(CLIENT_SECRET_KEY) : null;
    if (!client || !clientSecret) throw new GoogleAuthRequiredError('No Google OAuth client is set up; import one in Settings.', 'no_client');
    return {
      ...client,
      clientSecret,
    };
  }

  function readAccount() {
    return readJson(accountPath) ?? {};
  }

  async function tokenRequest(client, params) {
    let response = await fetchImpl(TOKEN_URI, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        ...params,
      }),
    });
    let body = await response.json().catch(() => ({}));
    return {
      ok: response.ok,
      status: response.status,
      body,
    };
  }

  function forgetToken(reason) {
    secrets.delete(REFRESH_TOKEN_KEY);
    session = null;
    lostReason = reason;
  }

  async function refresh() {
    let client = readClient();
    let refreshToken = secrets.get(REFRESH_TOKEN_KEY);
    if (!refreshToken) throw new GoogleAuthRequiredError('Not signed in to Google; sign in first.', lostReason ?? 'signed_out');
    let { ok, status, body } = await tokenRequest(client, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    if (!ok) {
      if (body.error === 'invalid_grant') {
        forgetToken('expired');
        throw new GoogleAuthRequiredError('The Google sign-in expired or was revoked; sign in again.', 'expired');
      }
      throw new Error(`Google token refresh failed (${status} ${body.error ?? ''}).`);
    }
    if (body.refresh_token) secrets.set(REFRESH_TOKEN_KEY, body.refresh_token);
    session = {
      accessToken: body.access_token,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
    };
    return session.accessToken;
  }

  async function exchangeCode(client, code, verifier, redirectUri, scopes) {
    let { ok, status, body } = await tokenRequest(client, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    if (!ok) throw new Error(`Google sign-in failed (${status} ${body.error ?? ''}).`);
    if (!body.refresh_token) throw new Error('Google returned no refresh token; remove the app\'s access and sign in again.');
    let granted = String(body.scope ?? '').split(' ').filter(Boolean);
    let missing = scopes.filter(scope => !granted.includes(scope));
    if (missing.length) throw new Error(`Google sign-in did not grant ${missing.join(', ')}; allow it on the consent screen.`);
    let account = emailFromIdToken(body.id_token);
    secrets.set(REFRESH_TOKEN_KEY, body.refresh_token);
    writeJsonAtomic(accountPath, {
      account,
      scopes: granted,
      obtainedAt: now(),
    }, PRIVATE_FILE);
    session = {
      accessToken: body.access_token,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
    };
    lostReason = null;
    return {
      account,
      scopes: granted,
    };
  }

  function listen(server, port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  }

  function waitForRedirect(server, state, timeoutMs) {
    return new Promise((resolve, reject) => {
      let timer = setTimeout(() => {
        server.close();
        reject(new Error('Google sign-in timed out.'));
      }, timeoutMs);
      server.on('request', (req, res) => {
        let target = req.url ?? '/';
        let url = URL.canParse(target, 'http://127.0.0.1') ? new URL(target, 'http://127.0.0.1') : null;
        if (!url?.searchParams.has('state')) {
          res.writeHead(404).end();
          return;
        }
        let error = url.searchParams.get('error');
        let valid = url.searchParams.get('state') === state && !error && url.searchParams.get('code');
        res.writeHead(valid ? 200 : 400, {
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end(valid ? 'Google access granted. You can close this tab.' : 'Google sign-in did not complete.');
        clearTimeout(timer);
        server.close();
        if (valid) resolve(url.searchParams.get('code'));
        else reject(new Error(`Google sign-in did not complete (${error ?? 'state mismatch'}).`));
      });
    });
  }

  return {
    method: /** @type {const} */ ('oauth'),

    /** @returns {GoogleAccountStatus} */
    status() {
      let client = readJson(clientPath);
      let account = readAccount();
      let signedIn = Boolean(client && secrets.get(REFRESH_TOKEN_KEY));
      return {
        method: 'oauth',
        clientConfigured: Boolean(client),
        clientType: client?.type ?? null,
        clientId: client?.clientId ?? null,
        signedIn,
        account: signedIn ? account.account ?? null : null,
        scopes: signedIn ? account.scopes ?? [] : [],
        secretStorage: secrets.kind,
        lostReason: signedIn ? null : lostReason,
      };
    },

    /**
     * Store a client the user imported (`parseOAuthClient` input). Replacing the client signs out, since a
     * refresh token belongs to the client that issued it.
     * @param {{ json?: string | object, clientId?: string, clientSecret?: string }} input
     * @returns {GoogleAccountStatus}
     */
    importClient(input) {
      let client = parseOAuthClient(input);
      let previous = readJson(clientPath);
      if (previous && previous.clientId !== client.clientId) forgetToken(null);
      secrets.set(CLIENT_SECRET_KEY, client.clientSecret);
      writeJsonAtomic(clientPath, {
        clientId: client.clientId,
        type: client.type,
        redirectUri: client.redirectUri,
        importedAt: now(),
      }, PRIVATE_FILE);
      return this.status();
    },

    /** Remove the client, its secret and the sign-in. */
    async removeClient() {
      await this.signOut();
      secrets.delete(CLIENT_SECRET_KEY);
      fs.rmSync(clientPath, {
        force: true,
      });
    },

    /**
     * Start a browser sign-in for `scopes`. Resolves once the loopback listener runs; `completion` settles when
     * Google redirects back (or after `timeoutMs`).
     * @param {object} params
     * @param {string[]} params.scopes API scopes to request (identity scopes are added)
     * @param {(url: string) => void} [params.openBrowser]
     * @param {number} [params.timeoutMs]
     * @returns {Promise<{ url: string, completion: Promise<{ account: string | null, scopes: string[] }> }>}
     */
    async startAuthorization({ scopes, openBrowser = openInBrowser, timeoutMs = 5 * 60_000 }) {
      let client = readClient();
      let verifier = crypto.randomBytes(32).toString('base64url');
      let state = crypto.randomBytes(16).toString('base64url');
      let server = http.createServer();
      let fixed = client.redirectUri ? new URL(client.redirectUri) : null;
      await listen(server, fixed ? Number(fixed.port) : 0);
      let address = /** @type {import('node:net').AddressInfo} */ (server.address());
      let redirectUri = client.redirectUri ?? `http://127.0.0.1:${address.port}`;
      let url = `${AUTH_URI}?${new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: [
          ...scopes,
          ...IDENTITY_SCOPES,
        ].join(' '),
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state,
        access_type: 'offline',
        include_granted_scopes: 'true',
        prompt: 'consent',
      })}`;
      let completion = waitForRedirect(server, state, timeoutMs)
        .then(code => exchangeCode(client, code, verifier, redirectUri, scopes));
      openBrowser(url);
      return {
        url,
        completion,
      };
    },

    /**
     * A valid access token, refreshed when it is about to expire.
     * @param {{ forceRefresh?: boolean }} [options]
     * @returns {Promise<string>}
     */
    async getAccessToken({ forceRefresh = false } = {}) {
      if (!forceRefresh && session && session.expiresAt - REFRESH_MARGIN_MS > now()) return session.accessToken;
      refreshing ??= refresh().finally(() => {
        refreshing = null;
      });
      return refreshing;
    },

    /** Revoke the grant (best effort) and forget the token. */
    async signOut() {
      let refreshToken = secrets.get(REFRESH_TOKEN_KEY);
      forgetToken(null);
      fs.rmSync(accountPath, {
        force: true,
      });
      if (!refreshToken) return;
      await fetchImpl(REVOKE_URI, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          token: refreshToken,
        }),
      }).catch(() => {});
    },

    /**
     * Take over the tracker queue's earlier file-based client and token (`<state>/google`): the secret and the
     * refresh token move to the secret store and the plain files are deleted. Nothing happens once a client is
     * set up here.
     * @param {string} legacyDir
     * @returns {boolean} whether something was imported
     */
    importLegacy(legacyDir) {
      let legacyClientPath = path.join(legacyDir, 'oauth-client.json');
      if (fs.existsSync(clientPath) || !fs.existsSync(legacyClientPath)) return false;
      this.importClient({
        json: fs.readFileSync(legacyClientPath, 'utf8'),
      });
      let legacyTokenPath = path.join(legacyDir, 'token.json');
      let token = readJson(legacyTokenPath);
      if (token?.refreshToken) {
        secrets.set(REFRESH_TOKEN_KEY, token.refreshToken);
        writeJsonAtomic(accountPath, {
          account: token.account ?? null,
          scopes: token.scopes ?? [],
          obtainedAt: token.obtainedAt ?? now(),
        }, PRIVATE_FILE);
      }
      fs.rmSync(legacyTokenPath, {
        force: true,
      });
      fs.rmSync(legacyClientPath, {
        force: true,
      });
      return true;
    },
  };
}
