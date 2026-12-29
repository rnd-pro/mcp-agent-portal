import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const {
  GLOBAL_SECTION_GROUP,
  getSidebarSections,
  isGlobalSection,
  sectionBelongsToWorkspace,
} = await import('../../web/router-registry.js?sidebar-groups-test');

function ids(sections) {
  return sections.map((section) => section.id);
}

describe('Agent Portal sidebar groups', () => {
  it('lists the tab tools apart from the global tools without duplicate links', () => {
    for (let projectId of [null, 'project-a']) {
      let { tabSections, globalSections } = getSidebarSections(projectId);
      let tabIds = ids(tabSections);
      let globalIds = ids(globalSections);
      assert.ok(tabIds.length > 0);
      assert.ok(globalIds.length > 0);
      assert.equal(new Set([...tabIds, ...globalIds]).size, tabIds.length + globalIds.length);
      assert.ok(globalSections.every((section) => section.group === GLOBAL_SECTION_GROUP));
    }
  });

  it('shows the same global tools in every tab and opens them on Home', () => {
    let home = ids(getSidebarSections(null).globalSections);
    assert.deepEqual(ids(getSidebarSections('project-a').globalSections), home);
    assert.deepEqual(ids(getSidebarSections('project-b').globalSections), home);
    for (let sectionId of home) {
      assert.equal(sectionBelongsToWorkspace(sectionId, null), true, `${sectionId} must open on Home`);
      assert.equal(sectionBelongsToWorkspace(sectionId, 'project-a'), false, `${sectionId} must not open in a project tab`);
    }
    assert.equal(isGlobalSection('resource-groups'), true);
    assert.equal(isGlobalSection('settings'), true);
  });

  it('keeps the shared views in both scopes: Home for all projects, a project tab for its own', () => {
    let home = ids(getSidebarSections(null).tabSections);
    let project = ids(getSidebarSections('project-a').tabSections);
    for (let sectionId of ['orchestration', 'workflow-board', 'changes', 'monitor']) {
      assert.ok(home.includes(sectionId), `Home lists ${sectionId}`);
      assert.ok(project.includes(sectionId), `a project tab lists ${sectionId}`);
      assert.equal(isGlobalSection(sectionId), false);
    }
    assert.ok(home.includes('dashboard'));
    assert.equal(project.includes('dashboard'), false);
    assert.ok(project.includes('agent-chat'));
    assert.ok(project.includes('explorer'));
    assert.equal(sectionBelongsToWorkspace('explorer', null), false);
  });
});
