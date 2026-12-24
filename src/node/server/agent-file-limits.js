import { parseMarkdownFrontmatter } from '../agents/frontmatter.js';

const AGENT_DIR = 'agents/';
const LIMIT_KEYS = Object.freeze(['resource_group', 'resourceGroup', 'group', 'provider', 'model', 'models']);

/**
 * The limit-deciding fields of an agent definition, or null when the content has no readable frontmatter.
 * @param {string} content
 * @returns {Array<[string, unknown]>|null}
 */
function limitFieldsOf(content) {
  let parsed;
  try {
    parsed = parseMarkdownFrontmatter(content);
  } catch {
    return null;
  }
  if (!parsed) return null;
  return LIMIT_KEYS.map(key => [key, parsed.meta[key] ?? null]);
}

/**
 * Whether writing `nextContent` over `storedContent` (null for a new file) changes a limit of an agent
 * definition. Unreadable content counts as a change; a path outside agents/ never does.
 * @param {string} cleanPath
 * @param {string|null} storedContent
 * @param {string} nextContent
 * @returns {boolean}
 */
export function agentWriteChangesLimits(cleanPath, storedContent, nextContent) {
  if (!cleanPath.toLowerCase().startsWith(AGENT_DIR)) return false;
  let next = limitFieldsOf(nextContent);
  if (next === null) return true;
  if (storedContent === null) return next.some(([, value]) => value !== null);
  let before = limitFieldsOf(storedContent);
  if (before === null) return true;
  return JSON.stringify(before) !== JSON.stringify(next);
}
