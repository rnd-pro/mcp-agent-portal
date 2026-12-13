import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

import { ALLOWED_HOSTS_ENV, createRequestGuard, isLoopbackHostname } from '../../src/node/server/request-origin.js';

function request(headers, remoteAddress = '127.0.0.1') {
  return {
    headers: {
      host: '127.0.0.1:4100',
      ...headers,
    },
    socket: {
      remoteAddress,
    },
  };
}

test('loopback host names cover localhost aliases and IP loopback only', () => {
  for (let name of ['localhost', 'agent-portal.localhost', '127.0.0.1', '127.1.2.3', '[::1]']) assert.equal(isLoopbackHostname(name), true, name);
  for (let name of ['localhost.evil.example', 'evil.example', '192.168.1.2', '']) assert.equal(isLoopbackHostname(name), false, name);
});

test('trusted origins: loopback tools, the desktop shell, the portal by IP, listed hosts; never foreign or null', () => {
  let guard = createRequestGuard({
    env: {
      [ALLOWED_HOSTS_ENV]: 'portal.example.org',
    },
  });
  let host = '192.168.1.5:4100';
  for (let origin of [
    'http://127.0.0.1:4100',
    'http://localhost:5173',
    'http://agent-portal.localhost',
    'tauri://localhost',
    'http://192.168.1.5:4100',
    'https://portal.example.org',
  ]) assert.equal(guard.isTrustedOrigin(origin, host), true, origin);
  for (let origin of [
    'https://evil.example',
    'null',
    'http://192.168.1.6:4100',
    'http://localhost.evil.example',
    'file:///tmp/page.html',
    'not a url',
  ]) assert.equal(guard.isTrustedOrigin(origin, host), false, origin);
  assert.equal(guard.isTrustedOrigin('http://evil.example:4100', 'evil.example:4100'), false, 'a rebound same-host name is not trusted');
  assert.equal(createRequestGuard({ env: {}, publicHost: true }).isTrustedOrigin('https://demo.example', 'demo.example'), true);
});

test('state-changing requests: foreign browser pages are refused, clients without Origin pass', () => {
  let guard = createRequestGuard({ env: {} });
  assert.equal(guard.changesState('POST'), true);
  assert.equal(guard.changesState('get'), false);
  assert.match(guard.crossSiteRefusal(request({
    origin: 'https://evil.example',
  })), /cross-site/);
  assert.match(guard.crossSiteRefusal(request({
    'sec-fetch-site': 'cross-site',
  })), /cross-site/);
  assert.equal(guard.crossSiteRefusal(request({})), null);
  assert.equal(guard.crossSiteRefusal(request({
    origin: 'http://localhost:6274',
    'sec-fetch-site': 'same-site',
  })), null);
  assert.match(guard.crossSiteRefusal(request({
    origin: 'http://localhost:6274',
    'sec-fetch-site': 'same-site',
  }), { sameOriginOnly: true }), /same-origin/, 'secrets accept only the portal page itself');
  assert.equal(guard.crossSiteRefusal(request({
    origin: 'http://agent-portal.localhost',
    'sec-fetch-site': 'same-origin',
  }), { sameOriginOnly: true }), null);
});

test('DNS rebinding: a local request for an unknown host name is refused', () => {
  let guard = createRequestGuard({ env: {} });
  assert.match(guard.hostRefusal(request({ host: 'rebind.evil.example:4100' })), /not served here/);
  for (let host of ['127.0.0.1:4100', 'localhost:4100', 'agent-portal.localhost', '[::1]:4100', '10.0.0.4:4100', `${os.hostname()}:4100`]) {
    assert.equal(guard.hostRefusal(request({ host })), null, host);
  }
  assert.equal(guard.hostRefusal(request({ host: 'nas.example:4100' }, '192.168.1.9')), null, 'LAN clients pass through network approval instead');
  assert.equal(createRequestGuard({ env: { [ALLOWED_HOSTS_ENV]: 'portal.example.org' } }).hostRefusal(request({ host: 'portal.example.org' })), null);
  assert.equal(createRequestGuard({ env: {}, publicHost: true }).hostRefusal(request({ host: 'demo.example' })), null);
});

test('CORS headers name a trusted origin, never a wildcard', () => {
  let guard = createRequestGuard({ env: {} });
  assert.deepEqual(guard.corsHeaders(request({ origin: 'http://localhost:6274' })), {
    'Access-Control-Allow-Origin': 'http://localhost:6274',
    Vary: 'Origin',
  });
  assert.equal(guard.corsHeaders(request({ origin: 'https://evil.example' })), null);
  assert.equal(guard.corsHeaders(request({})), null);
});

test('writes from the browser: only the portal page itself, never another page on a local port', () => {
  let guard = createRequestGuard({
    env: {
      [ALLOWED_HOSTS_ENV]: 'portal.example.org',
    },
  });
  let onPort = (headers) => ({
    ...request(headers),
    socket: {
      remoteAddress: '127.0.0.1',
      localPort: 4100,
    },
  });
  let allowed = {
    cli: {},
    ownPage: {
      origin: 'http://127.0.0.1:4100',
      'sec-fetch-site': 'same-origin',
    },
    ownPageOtherAlias: {
      origin: 'http://localhost:4100',
    },
    localHostProxy: {
      origin: 'http://agent-portal.localhost',
      'sec-fetch-site': 'same-origin',
    },
    desktopShell: {
      origin: 'tauri://localhost',
    },
    lanPage: {
      host: '192.168.1.5:4100',
      origin: 'http://192.168.1.5:4100',
    },
    machineName: {
      origin: `http://${os.hostname().replace(/\.local$/, '')}.local:4100`,
    },
    listedHost: {
      origin: 'https://portal.example.org',
      'sec-fetch-site': 'cross-site',
    },
  };
  for (let [caller, headers] of Object.entries(allowed)) assert.equal(guard.ownPageRefusal(onPort(headers)), null, caller);
  let refused = {
    otherLocalPort: {
      origin: 'http://localhost:6274',
      'sec-fetch-site': 'same-site',
    },
    otherLoopbackPortWithoutFetchMetadata: {
      origin: 'http://127.0.0.1:5173',
    },
    otherMachineNamePort: {
      origin: `http://${os.hostname().replace(/\.local$/, '')}.local:5173`,
    },
    foreign: {
      origin: 'https://evil.example',
    },
    nullOrigin: {
      origin: 'null',
    },
    crossSiteWithoutOrigin: {
      'sec-fetch-site': 'cross-site',
    },
  };
  for (let [caller, headers] of Object.entries(refused)) assert.match(String(guard.ownPageRefusal(onPort(headers))), /refused/, caller);
});
