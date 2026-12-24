import { cloudTeamMemory } from '../team-memory/team-memory-agents.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { projectWorkspace } from '../team-memory/project-workspace.js';
import { markdownSection } from '../team-memory/markdown-sections.js';
import { reflectionExcerpt } from './evidence.js';

// Without a stored key a workspace that several projects match by name or folder belongs to none of them.
function reflectionsPath(paths, projects, projectId) {
  let { key } = projectWorkspace(paths, projects[projectId] ?? null, null);
  let path = `workspace/${key}/reflections.md`;
  if (!key || paths.filter(item => item === path).length > 1) return null;
  let shared = !projects[projectId].teamMemoryKey && Object.entries(projects)
    .some(([id, project]) => id !== projectId && projectWorkspace(paths, project, null).key === key);
  return shared ? null : path;
}

/**
 * Resolve only the registered project's Observations section under its existing read scope.
 * @param {import('../state-graph.js').StateGraph} graph
 * @param {string} projectId
 * @param {{ memory?: ReturnType<typeof cloudTeamMemory>, workspace?: any }} [options] default: the installation's
 * @returns {Promise<{path: string, id: string, revision: string, text: string}>}
 */
export async function readReflection(graph, projectId, { memory = cloudTeamMemory(), workspace = pluginServices.get('googleWorkspace') } = {}) {
  if (!memory || !workspace?.routeAccess) throw new Error('Scoped Team Memory access is unavailable.');
  let session = memory.open();
  let path = reflectionsPath(await session.paths(), graph.get('projects') ?? {}, projectId);
  if (!path) throw new Error('The registered project has no unique Team Memory path.');
  let reference = `tm:${path}#observations`;
  let { sections } = await session.resolveSections([reference], {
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
