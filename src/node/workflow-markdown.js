import { markdownSection, sectionLinks } from './team-memory/markdown-sections.js';
import { parseMarkdownFrontmatter } from './agents/frontmatter.js';

export const WORKFLOW_MARKDOWN_SCHEMA = 'workflow-markdown/v1';

const ARTIFACT_SECTIONS = ['brief', 'plan', 'handoff', 'report', 'audit'];

/**
 * Read the descriptive sections of a work item without interpreting them as board commands.
 * Stage headings and prose remain inside their parent section.
 * @param {string} body
 * @returns {{ sections: Array<{ kind: string, text: string }>, sourceRequest: string|null,
 *   references: string[] }}
 */
export function workflowMarkdownArtifact(body) {
  let sections = ARTIFACT_SECTIONS.flatMap(kind => {
    let text = markdownSection(body, kind, 2);
    return text ? [{ kind, text }] : [];
  });
  let source = markdownSection(body, 'source-request', 2);
  return {
    sections,
    sourceRequest: source ? sectionLinks(source)[0] ?? null : null,
    references: sectionLinks(body),
  };
}

/**
 * Read the work-item frontmatter and preserve quoted scalar values from our exporter.
 * @param {string} content
 * @returns {{ meta: object, body: string }|null}
 */
export function parseWorkflowMarkdown(content) {
  if (!content) return null;
  let parsed = parseMarkdownFrontmatter(content);
  if (!parsed || parsed.meta.schema !== WORKFLOW_MARKDOWN_SCHEMA) return null;
  let header = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  for (let line of header.split(/\r?\n/)) {
    let scalar = line.match(/^([\w-]+):\s*("(?:\\.|[^"\\])*")\s*$/);
    if (!scalar) continue;
    try {
      parsed.meta[scalar[1]] = JSON.parse(scalar[2]);
    } catch {
      // Keep the value from the shared frontmatter parser.
    }
  }
  return parsed;
}

/**
 * @param {Record<string, string|number|boolean|null|undefined>} frontmatter
 * @param {string} body
 * @returns {string}
 */
export function buildWorkflowMarkdown(frontmatter, body = '') {
  let header = Object.entries(frontmatter)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
  return `---\n${header}\n---\n\n${String(body || '').trim()}\n`;
}

