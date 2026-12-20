export class ObserveError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function invalid(message) {
  return new ObserveError(400, 'invalid_request', message);
}

export function conflict(message) {
  return new ObserveError(409, 'conflict', message);
}

export function limit(message) {
  return new ObserveError(429, 'limit', message);
}

export function missing(message) {
  return new ObserveError(404, 'not_found', message);
}
