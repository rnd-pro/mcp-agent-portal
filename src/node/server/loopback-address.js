const LOOPBACK_ADDRESS = /^(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i;

/**
 * Whether a socket's remote address is this machine: 127.0.0.0/8, ::1 or an IPv4-mapped 127.x address. A missing
 * address (the socket is already gone) is not.
 * @param {string|undefined} address
 * @returns {boolean}
 */
export function isLoopbackAddress(address) {
  return address === '::1' || LOOPBACK_ADDRESS.test(String(address ?? ''));
}
