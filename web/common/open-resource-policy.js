import { navigate } from 'symbiote-ui/layout';

/**
 * Open the resource policy editor (Resource Groups, a Home tool): models per stage, inherited values, launch
 * checks, context and delegation limits. A project opens on its own layer.
 * @param {string|null} [projectId]
 */
export function openResourcePolicy(projectId = null) {
  navigate('resource-groups', '', {
    project: null,
    view: 'policy',
    layer: projectId || null,
  });
}
