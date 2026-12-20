import { cloudTeamMemory } from '../team-memory/team-memory-agents.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { markdownSection } from '../team-memory/markdown-sections.js';
import { reflectionExcerpt } from './evidence.js';

function projectSlug(project) {
  let name = typeof project?.name === 'string' ? project.name.trim().toLowerCase() : '';
  return name.replace(/\s+/g, '-');
}

/**
 * Resolve only the registered project's Observations section under its existing read scope.
 * @param {import('../state-graph.js').StateGraph} graph
 * @param {string} projectId
 * @returns {Promise<{path: string, id: string, revision: string, text: string}>}
 */
export async function readReflection(graph, projectId) {
  let project = graph.get('projects/' + projectId);
  let slug = projectSlug(project);
  let projects = Object.values(graph.get('projects') ?? {});
  if (!project || !/^[a-z0-9][a-z0-9-]*$/.test(slug)
    || projects.filter(item => projectSlug(item) === slug).length !== 1) {
    throw new Error('The registered project has no unique Team Memory path.');
  }
  let memory = cloudTeamMemory();
  let workspace = pluginServices.get('googleWorkspace');
  if (!memory || !workspace?.routeAccess) throw new Error('Scoped Team Memory access is unavailable.');
  let path = `workspace/${slug}/reflections.md`;
  let reference = `tm:${path}#observations`;
  let { sections } = await memory.open().resolveSections([reference], {
    authorize: async document => {
      if (document.path !== path) return false;
      let access = await workspace.routeAccess({
        verified: true, role: 'orchestrator', stage: 'observe', projectId,
      }, [document]);
      return access.docsRead === true
        && access.documents?.some(item => item.id === document.id && item.read === true);
    },
  });
  let section = sections.find(item => item.path === path && item.section === 'observations');
  if (!section?.id || !section.revision || !markdownSection(section.text, 'observations', 2)) {
    throw new Error('The authorized Observations section is unavailable.');
  }
  return { path, id: section.id, revision: section.revision, text: reflectionExcerpt(section.text) };
}
