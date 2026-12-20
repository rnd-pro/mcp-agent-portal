// The Team Memory metadata catalog: one entry per source path, its document link and the metadata block of
// the source (id, scope, description, activation, related contexts, skills and workflows). Activation
// conditions come from these blocks only; the Portal keeps no route registry of its own.
const DOC_URL_RE = /https:\/\/docs\.google\.com\/document\/d\/([\w-]+)/;
const PATH_RE = /^[\w.@-]+(?:\/[\w.@-]+)*\.md$/;
const ACTIVATION_KEYS = new Set([
  'anyText',
  'anyFiles',
  'anyPaths',
  'anyDependencies',
]);
const LIST_KEYS = {
  related_contexts: 'relatedContexts',
  related_skills: 'relatedSkills',
  related_workflows: 'relatedWorkflows',
};

/**
 * @typedef {object} CatalogEntry
 * @property {string} path source path (`skills/code/code-style.md`)
 * @property {string} documentId
 * @property {string|null} id
 * @property {string|null} scope `global`, `provider`, `project`, ...
 * @property {string} description
 * @property {Record<string, string[]>|null} activation `anyText`, `anyFiles`, `anyPaths`, `anyDependencies`
 * @property {string[]} relatedContexts
 * @property {string[]} relatedSkills
 * @property {string[]} relatedWorkflows
 * @property {string} [name]
 * @property {string} [role]
 * @property {string} [color]
 * @property {string} [icon]
 * @property {string} [resource_group]
 * @property {string} [resourceGroup]
 * @property {string} [group]
 */

/**
 * @param {string} value
 * @returns {string}
 */
function unquote(value) {
  let text = String(value).trim();
  return /^(['"]).*\1$/.test(text) ? text.slice(1, -1) : text;
}

/**
 * A metadata block as the Docs export gives it: indentation is lost, so the activation keys are known by
 * name and list items follow the key they belong to.
 * @param {string[]} lines
 * @returns {Omit<CatalogEntry, 'path' | 'documentId'>}
 */
function parseBlock(lines) {
  let entry = {
    id: null,
    scope: null,
    description: '',
    activation: null,
    relatedContexts: [],
    relatedSkills: [],
    relatedWorkflows: [],
  };
  let list = null;
  for (let line of lines) {
    let item = line.match(/^-\s+(.*)$/);
    if (item) {
      list?.push(unquote(item[1]));
      continue;
    }
    let pair = line.match(/^([\w]+):\s*(.*)$/);
    if (!pair) continue;
    let [, key, value] = pair;
    list = null;
    if (ACTIVATION_KEYS.has(key)) {
      entry.activation ??= {};
      list = entry.activation[key] = [];
    } else if (LIST_KEYS[key]) {
      list = entry[LIST_KEYS[key]];
    } else if (key === 'id' || key === 'scope') {
      entry[key] = unquote(value) || null;
    } else if (['name', 'role', 'color', 'icon', 'resource_group', 'resourceGroup', 'group'].includes(key)) {
      entry[key] = unquote(value);
    } else if (key === 'description') {
      entry.description = unquote(value);
    }
  }
  return entry;
}

/**
 * Entries of the metadata catalog document (its Markdown export): a source path line, its document URL,
 * then the source's metadata between `---` lines. A path without a block is listed with empty metadata.
 * @param {string} markdown
 * @returns {CatalogEntry[]}
 */
export function parseMetadataCatalog(markdown) {
  let lines = String(markdown).split(/\r?\n/)
    .map(line => line.replace(/\\(.)/g, '$1').trim())
    .filter(Boolean);
  let entries = [];
  let current = null;
  let block = null;
  for (let line of lines) {
    if (block) {
      if (line === '---') {
        Object.assign(current, parseBlock(block));
        block = null;
        current = null;
      } else {
        block.push(line);
      }
      continue;
    }
    if (PATH_RE.test(line)) {
      current = {
        path: line,
        documentId: null,
        ...parseBlock([]),
      };
      entries.push(current);
      continue;
    }
    let url = line.match(DOC_URL_RE);
    if (url && current && !current.documentId) {
      current.documentId = url[1];
      continue;
    }
    if (line === '---' && current?.documentId) block = [];
  }
  return entries.filter(entry => entry.documentId);
}

/**
 * Canonical link of a Team Memory document.
 * @param {string} documentId
 * @returns {string}
 */
export function documentLink(documentId) {
  return `https://docs.google.com/document/d/${documentId}/edit`;
}
