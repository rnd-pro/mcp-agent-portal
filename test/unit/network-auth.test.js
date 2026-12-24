import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createNetworkAuthController, isApprovedNetworkRequest, isLocalRequest } from '../../src/node/server/network-auth.js';
import { localOwnerPage } from '../../src/node/server/caller-audit.js';

function makeReq(method, url, { address = '192.168.1.20', cookie = '', body } = {}) {
  let req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {
    host: '192.168.1.10:51615',
    'user-agent': 'Quest Browser',
    ...(cookie ? { cookie } : {}),
  };
  req.socket = { remoteAddress: address };
  req.destroy = (err) => req.emit('error', err);
  process.nextTick(() => {
    if (body !== undefined) req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  return req;
}

function makeRes() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

describe('network auth', () => {
  it('treats loopback requests as already authorized', () => {
    assert.equal(isLocalRequest(makeReq('GET', '/', { address: '127.0.0.1' })), true);
    assert.equal(isLocalRequest(makeReq('GET', '/', { address: '::ffff:127.0.0.1' })), true);
    assert.equal(isLocalRequest(makeReq('GET', '/', { address: '192.168.1.20' })), false);
  });

  it('requires approval for LAN browser requests', () => {
    let auth = createNetworkAuthController();
    let res = makeRes();
    let allowed = auth.requireNetworkAuthorization(makeReq('GET', '/'), res);

    assert.equal(allowed, false);
    assert.equal(res.status, 403);
    assert.match(res.body, /Waiting for local approval/);
    assert.match(res.body, /sn-network-approval-cell-bg/);
    assert.match(res.body, /sn-network-approval-canvas/);
    assert.match(res.body, /--sn-cell-bg/);
    assert.doesNotMatch(res.body, /ap-auth-/);
    assert.equal(auth.listPending().length, 1);
  });

  it('allows configured public diagnostic and asset paths without creating approval requests', () => {
    let auth = createNetworkAuthController({
      publicPaths: ['/status.html', '/packages/'],
    });
    let diagnosticsRes = makeRes();
    let assetRes = makeRes();

    assert.equal(
      auth.requireNetworkAuthorization(makeReq('GET', '/status.html'), diagnosticsRes),
      true,
    );
    assert.equal(
      auth.requireNetworkAuthorization(makeReq('GET', '/packages/symbiote-ui/index.js'), assetRes),
      true,
    );
    assert.equal(auth.listPending().length, 0);
  });

  it('approves a pending LAN request from a local route and issues a session cookie', async () => {
    let auth = createNetworkAuthController();
    let denied = makeRes();
    auth.requireNetworkAuthorization(makeReq('GET', '/'), denied);
    let [pending] = auth.listPending();

    let approveRes = makeRes();
    await auth.routes()['POST /api/network-auth/approve'](
      makeReq('POST', '/api/network-auth/approve', {
        address: '127.0.0.1',
        body: { id: pending.id },
      }),
      approveRes,
    );
    assert.equal(approveRes.status, 200);

    let waitRes = makeRes();
    await auth.routes()['GET /api/network-auth/wait'](
      makeReq('GET', `/api/network-auth/wait?id=${pending.id}`),
      waitRes,
    );
    assert.equal(waitRes.status, 200);
    assert.equal(waitRes.json().ok, true);
    assert.match(waitRes.headers['Set-Cookie'], /ap_lan_session=/);

    let cookie = waitRes.headers['Set-Cookie'].split(';')[0];
    let client = makeReq('GET', '/', { cookie });
    assert.equal(auth.identityFor(client), pending.id);
    assert.equal(auth.approve(pending.id).id, pending.id);
    assert.equal(auth.reject(pending.id).id, pending.id);
    assert.equal(auth.hasAuthorizedUpgrade(client), false);
    assert.equal(auth.identityFor(client), null);
  });

  it('does not allow LAN browsers to approve other LAN browsers', async () => {
    let auth = createNetworkAuthController();
    let res = makeRes();
    await auth.routes()['POST /api/network-auth/approve'](
      makeReq('POST', '/api/network-auth/approve', { body: { id: 'missing' } }),
      res,
    );
    assert.equal(res.status, 403);
  });

  it('counts an approved network session as the owner page only with own-origin page headers', async () => {
    let auth = createNetworkAuthController();
    auth.requireNetworkAuthorization(makeReq('GET', '/'), makeRes());
    let [pending] = auth.listPending();
    await auth.routes()['POST /api/network-auth/approve'](
      makeReq('POST', '/api/network-auth/approve', { address: '127.0.0.1', body: { id: pending.id } }),
      makeRes(),
    );
    let waitRes = makeRes();
    await auth.routes()['GET /api/network-auth/wait'](makeReq('GET', `/api/network-auth/wait?id=${pending.id}`), waitRes);
    let cookie = waitRes.headers['Set-Cookie'].split(';')[0];
    let pageHeaders = { origin: 'http://192.168.1.10:51615', 'sec-fetch-site': 'same-origin' };
    let withSession = () => {
      let req = makeReq('POST', '/api/workflow-board/cards', { cookie });
      req.headers = { ...req.headers, ...pageHeaders };
      return req;
    };
    let approved = withSession();
    assert.equal(auth.identityFor(approved), pending.id);
    assert.equal(isApprovedNetworkRequest(approved), true);
    assert.equal(localOwnerPage(approved), true);

    let noCookie = makeReq('POST', '/api/workflow-board/cards');
    noCookie.headers = { ...noCookie.headers, ...pageHeaders };
    assert.equal(localOwnerPage(noCookie), false);

    let crossSite = withSession();
    crossSite.headers = { ...crossSite.headers, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' };
    assert.equal(localOwnerPage(crossSite), false);

    let noPageHeaders = withSession();
    noPageHeaders.headers = { ...noPageHeaders.headers, origin: undefined, 'sec-fetch-site': undefined };
    assert.equal(localOwnerPage(noPageHeaders), false);

    auth.reject(pending.id);
    let rejected = withSession();
    assert.equal(localOwnerPage(rejected), false);
  });
});
