import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { writeJsonAtomic } from '../ops/file-lock.js';
import { portalStateDir } from '../ops/portal-paths.js';

export const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

const IDENTITY_SCOPES = [
  'openid',
  'email',
];
const AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const REVOKE_URI = 'https://oauth2.googleapis.com/revoke';
const REFRESH_MARGIN_MS = 60_000;
const PRIVATE_FILE = {
  mode: 0o600,
  dirMode: 0o700,
};

export class GoogleAuthRequiredError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.code = 'google_auth_required';
  }
}

/**
 * Access to Google APIs for one account. The OAuth kind acts as the person who signed in; a service-account
 * kind (not implemented yet) would act as that account. Both give the Sheets source the same contract.
 * @typedef {object} GoogleAuth
 * @property {string} kind
 * @property {(options?: { forceRefresh?: boolean }) => Promise<string>} getAccessToken
 * @property {() => GoogleAuthStatus} status
 */

/**
 * @typedef {object} GoogleAuthStatus
 * @property {string} kind
 * @property {boolean} clientConfigured the OAuth client file exists
 * @property {boolean} signedIn a refresh token is stored
 * @property {string | null} account email the stored token acts as
 * @property {string[]} scopes granted scopes
 * @property {string} clientPath
 * @property {string} tokenPath
 */

/**
 * The app-owned folder for the Google client file and token (`<portal state>/google`).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function googleAuthDir(env = process.env) {
  return path.join(portalStateDir(env), 'google');
}

function base64url(buffer) {
  return buffer.toString('base64url');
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
  child.on('error', error => console.error(`[google-auth] could not open the browser: ${error.message}`));
  child.unref();
}

/**
 * Google OAuth for an installed app: the system browser shows Google's consent screen and returns to a loopback
 * listener on 127.0.0.1; the code exchange uses PKCE (S256). The client file is the "Desktop app" OAuth client
 * JSON downloaded from Google Cloud; the refresh token is kept next to it with owner-only permissions.
 * @param {object} [options]
 * @param {string} [options.dir] folder of `oauth-client.json` and `token.json` (default: googleAuthDir())
 * @param {string[]} [options.scopes] API scopes (default: spreadsheets)
 * @param {typeof fetch} [options.fetch]
 * @param {() => number} [options.now]
 */
export function createGoogleOAuth(options = {}) {
  let dir = options.dir ?? googleAuthDir();
  let scopes = options.scopes ?? [
    GOOGLE_SHEETS_SCOPE,
  ];
  let fetchImpl = options.fetch ?? globalThis.fetch;
  let now = options.now ?? Date.now;
  let clientPath = path.join(dir, 'oauth-client.json');
  let tokenPath = path.join(dir, 'token.json');
  let refreshing = null;

  function readClient() {
    let data = readJson(clientPath);
    if (!data) throw new GoogleAuthRequiredError(`No Google OAuth client file at ${clientPath}.`);
    let client = data.installed;
    if (!client?.client_id) {
      throw new Error(`${clientPath} is not a "Desktop app" OAuth client (expected an "installed" section).`);
    }
    return {
      clientId: client.client_id,
      clientSecret: client.client_secret ?? '',
      tokenUri: client.token_uri ?? TOKEN_URI,
    };
  }

  function readToken() {
    return readJson(tokenPath);
  }

  function saveToken(token) {
    writeJsonAtomic(tokenPath, token, PRIVATE_FILE);
  }

  async function tokenRequest(client, params) {
    let response = await fetchImpl(client.tokenUri, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: client.clientId,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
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

  async function refresh(token) {
    let client = readClient();
    let { ok, status, body } = await tokenRequest(client, {
      grant_type: 'refresh_token',
      refresh_token: token.refreshToken,
    });
    if (!ok) {
      if (body.error === 'invalid_grant') {
        fs.rmSync(tokenPath, {
          force: true,
        });
        throw new GoogleAuthRequiredError('The Google sign-in expired or was revoked; sign in again.');
      }
      throw new Error(`Google token refresh failed (${status} ${body.error ?? ''}).`);
    }
    let next = {
      ...token,
      accessToken: body.access_token,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
      ...(body.scope ? { scopes: body.scope.split(' ') } : {}),
    };
    saveToken(next);
    return next.accessToken;
  }

  async function exchangeCode(client, code, verifier, redirectUri) {
    let { ok, status, body } = await tokenRequest(client, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    if (!ok) throw new Error(`Google sign-in failed (${status} ${body.error ?? ''}).`);
    if (!body.refresh_token) throw new Error('Google returned no refresh token; remove the app\'s access and sign in again.');
    let granted = String(body.scope ?? '').split(' ');
    let missing = scopes.filter(scope => !granted.includes(scope));
    if (missing.length) throw new Error(`Google sign-in did not grant ${missing.join(', ')}; allow it on the consent screen.`);
    let account = emailFromIdToken(body.id_token);
    saveToken({
      account,
      scopes: granted,
      refreshToken: body.refresh_token,
      accessToken: body.access_token,
      expiresAt: now() + Number(body.expires_in ?? 0) * 1000,
      obtainedAt: now(),
    });
    return {
      account,
    };
  }

  function waitForRedirect(server, state, timeoutMs) {
    return new Promise((resolve, reject) => {
      let timer = setTimeout(() => {
        server.close();
        reject(new Error('Google sign-in timed out.'));
      }, timeoutMs);
      server.on('request', (req, res) => {
        let url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (!url.searchParams.has('state')) {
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
    kind: 'oauth',

    /** @returns {GoogleAuthStatus} */
    status() {
      let token = readToken();
      return {
        kind: 'oauth',
        clientConfigured: fs.existsSync(clientPath),
        signedIn: Boolean(token?.refreshToken),
        account: token?.account ?? null,
        scopes: token?.scopes ?? [],
        clientPath,
        tokenPath,
      };
    },

    /**
     * Start a browser sign-in. Resolves once the loopback listener runs; `completion` settles when Google
     * redirects back (or after `timeoutMs`).
     * @param {object} [options]
     * @param {(url: string) => void} [options.openBrowser] default: the system browser
     * @param {number} [options.timeoutMs]
     * @returns {Promise<{ url: string, completion: Promise<{ account: string | null }> }>}
     */
    async startAuthorization({ openBrowser = openInBrowser, timeoutMs = 5 * 60_000 } = {}) {
      let client = readClient();
      let verifier = base64url(crypto.randomBytes(32));
      let state = base64url(crypto.randomBytes(16));
      let server = http.createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      let address = /** @type {import('node:net').AddressInfo} */ (server.address());
      let redirectUri = `http://127.0.0.1:${address.port}`;
      let url = `${AUTH_URI}?${new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: [
          ...scopes,
          ...IDENTITY_SCOPES,
        ].join(' '),
        code_challenge: base64url(crypto.createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
        state,
        access_type: 'offline',
        prompt: 'consent',
      })}`;
      let completion = waitForRedirect(server, state, timeoutMs)
        .then(code => exchangeCode(client, code, verifier, redirectUri));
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
      let token = readToken();
      if (!token?.refreshToken) throw new GoogleAuthRequiredError('Not signed in to Google; sign in first.');
      if (!forceRefresh && token.accessToken && token.expiresAt - REFRESH_MARGIN_MS > now()) return token.accessToken;
      refreshing ??= refresh(token).finally(() => {
        refreshing = null;
      });
      return refreshing;
    },

    /** Revoke the stored grant (best effort) and delete the token file. */
    async signOut() {
      let token = readToken();
      fs.rmSync(tokenPath, {
        force: true,
      });
      if (!token?.refreshToken) return;
      await fetchImpl(REVOKE_URI, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          token: token.refreshToken,
        }),
      }).catch(() => {});
    },
  };
}

/**
 * @typedef {object} GoogleAuthDeps
 * @property {string} [dir] credential folder (default: googleAuthDir()); never taken from the shared settings
 * @property {typeof fetch} [fetch]
 * @property {() => number} [now]
 */

/** @type {Record<string, (config: object, deps: GoogleAuthDeps) => GoogleAuth>} */
const AUTH_TYPES = {
  oauth: (config, deps) => createGoogleOAuth(deps),
};

/**
 * Google auth for a task source's `auth` config: `{ type: 'oauth' }` (default). A service account would be
 * one more entry here returning the same `GoogleAuth` contract, with its key file in the same app-owned folder.
 * @param {{ type?: string }} [config]
 * @param {GoogleAuthDeps} [deps]
 * @returns {GoogleAuth}
 */
export function createGoogleAuth(config = {}, deps = {}) {
  let factory = AUTH_TYPES[config.type ?? 'oauth'];
  if (!factory) throw new Error(`Unknown Google auth type "${config.type}". Known types: ${Object.keys(AUTH_TYPES).join(', ')}.`);
  return factory(config, deps);
}
