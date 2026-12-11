/**
 * Google's one-page setup of an OAuth client for the user's own account (no consent screen, no verification),
 * preset to a Desktop client flagged for AI agents, which the Workspace MCP servers require.
 */
export const PERSONAL_MODE_SETUP_URL = 'https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true';

const CLIENT_ID_PATTERN = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
const LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
]);

/**
 * An OAuth client the app can sign in with. `desktop` clients accept any loopback port; a `web` client works
 * only with a loopback redirect URI registered on it, which then fixes the port.
 * @typedef {object} OAuthClient
 * @property {string} clientId
 * @property {string} clientSecret
 * @property {'desktop' | 'web'} type
 * @property {string | null} redirectUri fixed redirect of a web client, null for a desktop client
 */

export class OAuthClientError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function loopbackRedirect(uris = []) {
  return uris.find((uri) => {
    try {
      let url = new URL(uri);
      return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && url.port;
    } catch {
      return false;
    }
  }) ?? null;
}

/**
 * Read a client from the JSON Google Cloud downloads (`installed` for Desktop, `web` for Web application) or
 * from a pasted client id and secret (a Desktop client). Throws `OAuthClientError` with a code the UI explains:
 * `invalid_client_json`, `invalid_client_id`, `missing_client_secret`, `unsupported_client_type`,
 * `web_client_without_loopback`.
 * @param {{ json?: string | object, clientId?: string, clientSecret?: string }} input
 * @returns {OAuthClient}
 */
export function parseOAuthClient(input) {
  if (input.json !== undefined) {
    let data = input.json;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        throw new OAuthClientError('invalid_client_json', 'The file is not JSON. Download the client JSON from Google Cloud again.');
      }
    }
    if (data?.installed) return checkedClient(data.installed.client_id, data.installed.client_secret, 'desktop', null);
    if (data?.web) {
      let redirectUri = loopbackRedirect(data.web.redirect_uris);
      if (!redirectUri) {
        throw new OAuthClientError('web_client_without_loopback', 'This Web application client has no http://127.0.0.1:<port> redirect URI, so the app cannot receive the sign-in. Create a Desktop app client instead.');
      }
      return checkedClient(data.web.client_id, data.web.client_secret, 'web', redirectUri);
    }
    throw new OAuthClientError('unsupported_client_type', 'This is not an OAuth client JSON of a Desktop app or Web application client.');
  }
  return checkedClient(input.clientId, input.clientSecret, 'desktop', null);
}

function checkedClient(clientId, clientSecret, type, redirectUri) {
  let id = String(clientId ?? '').trim();
  let secret = String(clientSecret ?? '').trim();
  if (!CLIENT_ID_PATTERN.test(id)) throw new OAuthClientError('invalid_client_id', 'The client ID should look like 1234-abc.apps.googleusercontent.com.');
  if (!secret) throw new OAuthClientError('missing_client_secret', 'The client secret is missing.');
  return {
    clientId: id,
    clientSecret: secret,
    type,
    redirectUri,
  };
}
