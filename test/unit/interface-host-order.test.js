import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearInterfaceHost,
  hostEvents,
  isPanelParked,
  setInterfaceHost,
} from '../../web/common/interface-host.js';

let log = [];
let originalDocument = globalThis.document;
let presentHost = { contains: (workspace) => workspace?.inPresent === true };

hostEvents.addEventListener('host-leave', () => log.push('leave'));
hostEvents.addEventListener('host-enter', () => log.push('enter'));

function themeHost() {
  return { contains: (workspace) => workspace?.inTheme === true };
}

beforeEach(() => {
  log = [];
  globalThis.document = { getElementById: (id) => (id === 'main-layout' ? presentHost : null) };
});

afterEach(() => {
  clearInterfaceHost();
  globalThis.document = originalDocument;
});

test('mounting a theme signals leave before enter, so present panels park before theme panels resume', () => {
  setInterfaceHost(themeHost(), 'sample', null);
  assert.deepEqual(log, ['leave', 'enter']);
});

test('clearing a theme host signals once, and clearing again without a host is silent', () => {
  setInterfaceHost(themeHost(), 'sample', null);
  log = [];
  clearInterfaceHost();
  clearInterfaceHost();
  assert.deepEqual(log, ['leave', 'enter']);
});

test('with no theme mounted, a panel inside the present interface is not parked', () => {
  assert.equal(isPanelParked({ closest: () => ({ inPresent: true }) }), false);
  assert.equal(isPanelParked(null), false);
});

test('while a theme host is active, a panel outside it is parked and a panel inside it is not', () => {
  setInterfaceHost(themeHost(), 'sample', null);
  assert.equal(isPanelParked({ closest: () => ({ inPresent: true }) }), true);
  assert.equal(isPanelParked({ closest: () => ({ inTheme: true }) }), false);
  assert.equal(isPanelParked({ closest: () => null }), false, 'a panel outside any project workspace is never parked');
});

test('after the theme host is cleared, a theme panel is parked while a present panel is not', () => {
  setInterfaceHost(themeHost(), 'sample', null);
  clearInterfaceHost();
  assert.equal(isPanelParked({ closest: () => ({ inTheme: true }) }), true);
  assert.equal(isPanelParked({ closest: () => ({ inPresent: true }) }), false);
});
