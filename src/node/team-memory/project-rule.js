import fs from 'node:fs';
import path from 'node:path';
import { getTeamMemoryRoot } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';
import { projectDocuments, shortHash } from './run-preparation.js';
import { cloudTeamMemory } from './team-memory-agents.js';

// A standing permission is a sentence the owner wrote into the project context in Team Memory, the document agents
// receive with every run. An agent that relies on one quotes it, and the host looks the quote up in the current
// document. The host does not interpret the rule: whether it covers the case is judged by the agent and the audit.

/** @typedef {{ document: string, revision: string|null, quote: string }} ProjectRule */

const QUOTE_MIN = 40;

// Markdown exports differ in escapes, emphasis and line breaks.
function plain(text) {
  return text.replace(/[\\*`]/g, '').replace(/\s+/g, ' ').trim();
}

async function projectContext(project, memory, root) {
  let session = memory?.open();
  if (session) {
    let [document] = projectDocuments(await session.catalog(), project, null);
    return document ? session.documentByPath(document) : null;
  }
  if (!root) return null;
  let [document] = projectDocuments({
    has: name => fs.existsSync(path.join(root, name)),
  }, project, null);
  if (!document) return null;
  let text = fs.readFileSync(path.join(root, document), 'utf8');
  return {
    path: document,
    text,
    revision: shortHash(text),
  };
}

/**
 * @param {{ name?: string|null, path?: string|null }|null} project
 * @param {unknown} quote the rule, word for word
 * @param {{ memory?: ReturnType<typeof cloudTeamMemory>, root?: string|null }} [options] default: the installation's Team Memory
 * @returns {Promise<ProjectRule|null>} null when the project context does not hold the quoted text now
 */
export async function quotedProjectRule(project, quote, { memory = cloudTeamMemory(), root = getTeamMemoryRoot() } = {}) {
  let wanted = typeof quote === 'string' ? plain(quote) : '';
  if (wanted.length < QUOTE_MIN) return null;
  let context = await projectContext(project, memory, root);
  return context && plain(context.text).includes(wanted) ? {
    document: context.path,
    revision: context.revision,
    quote: wanted,
  } : null;
}
