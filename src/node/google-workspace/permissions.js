/** @typedef {'sheets' | 'docs' | 'drive'} WorkspaceProduct */
/** @typedef {'queue' | 'agents'} WorkspaceConsumer */
/** @typedef {'none' | 'read' | 'write'} AccessLevel */
/** @typedef {Record<WorkspaceProduct, AccessLevel>} ProductAccess */
/** @typedef {Record<WorkspaceConsumer, ProductAccess>} WorkspacePermissions */

export const PRODUCTS = [
  'sheets',
  'docs',
  'drive',
];

export const CONSUMERS = [
  'queue',
  'agents',
];

const LEVELS = [
  'none',
  'read',
  'write',
];

/** @type {WorkspacePermissions} */
export const DEFAULT_PERMISSIONS = {
  queue: {
    sheets: 'write',
    docs: 'none',
    drive: 'none',
  },
  agents: {
    sheets: 'read',
    docs: 'read',
    drive: 'read',
  },
};

const PRODUCT_SCOPES = {
  sheets: {
    read: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    write: 'https://www.googleapis.com/auth/spreadsheets',
  },
  docs: {
    read: 'https://www.googleapis.com/auth/documents.readonly',
    write: 'https://www.googleapis.com/auth/documents',
  },
  drive: {
    read: 'https://www.googleapis.com/auth/drive.readonly',
    write: 'https://www.googleapis.com/auth/drive',
  },
};

export const IDENTITY_SCOPES = [
  'openid',
  'email',
];

/**
 * Permissions from config, with unknown products or levels replaced by the defaults.
 * @param {Partial<Record<string, Partial<Record<string, string>>>>} [config]
 * @returns {WorkspacePermissions}
 */
export function normalizePermissions(config = {}) {
  let permissions = /** @type {WorkspacePermissions} */ ({});
  for (let consumer of CONSUMERS) {
    permissions[consumer] = /** @type {ProductAccess} */ ({});
    for (let product of PRODUCTS) {
      let level = config?.[consumer]?.[product];
      permissions[consumer][product] = LEVELS.includes(level) ? level : DEFAULT_PERMISSIONS[consumer][product];
    }
  }
  return permissions;
}

/**
 * The Google scopes one sign-in needs to serve every consumer: per product the highest level any consumer has.
 * @param {WorkspacePermissions} permissions
 * @returns {string[]}
 */
export function requiredScopes(permissions) {
  let scopes = [];
  for (let product of PRODUCTS) {
    let levels = CONSUMERS.map(consumer => permissions[consumer][product]);
    let level = levels.includes('write') ? 'write' : levels.includes('read') ? 'read' : null;
    if (level) scopes.push(PRODUCT_SCOPES[product][level]);
  }
  return scopes;
}

/**
 * Whether a granted scope set covers `level` access to `product` (a write scope also covers reading).
 * @param {string[]} granted
 * @param {WorkspaceProduct} product
 * @param {AccessLevel} level
 * @returns {boolean}
 */
export function scopesCover(granted, product, level) {
  if (level === 'none') return true;
  let scopes = PRODUCT_SCOPES[product];
  if (granted.includes(scopes.write)) return true;
  return level === 'read' && granted.includes(scopes.read);
}

/**
 * Whether a consumer with `level` access may call a tool: read access allows only tools the server marks
 * read-only (`annotations.readOnlyHint`).
 * @param {{ annotations?: { readOnlyHint?: boolean } }} tool
 * @param {AccessLevel} level
 * @returns {boolean}
 */
export function toolAllowed(tool, level) {
  if (level === 'write') return true;
  return level === 'read' && tool?.annotations?.readOnlyHint === true;
}
