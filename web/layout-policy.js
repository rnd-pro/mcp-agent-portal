import { LayoutTree } from 'symbiote-ui/layout';
import { getLayout } from './router-registry.js';

export const sectionLayoutMigrations = {
  dashboard: {
    requiredPanelTypes: new Set(['agent-process-graph']),
    disallowedPanelTypes: new Set(['action-board']),
  },
  orchestration: {
    disallowedPanelTypes: new Set(['group-mgr', 'workflow-exp', 'pipeline-mgr']),
  },
  skills: {
    disallowedPanelTypes: new Set(['peer-review']),
    requiredPanelTypes: new Set(['agent-portal-tree', 'agent-portal-library', 'skill-meta']),
  },
  'workflow-board': {
    requiredPanelTypes: new Set(['workflow-card-inspector']),
  },
  'agent-chat': {
    requiredPanelTypes: new Set(['agent-process-graph']),
  },
};

function hasResponsiveBehavior(behavior) {
  return behavior
    && typeof behavior.importance === 'number'
    && typeof behavior.minInlineSize === 'number'
    && typeof behavior.minBlockSize === 'number'
    && ['auto', 'manual', 'never'].includes(behavior.collapse)
    && ['collapse', 'scroll-inline', 'scroll-block', 'scroll'].includes(behavior.overflow)
    && ['preserve', 'stack', 'scroll-inline'].includes(behavior.responsiveMode);
}

function isUiInvokedPanel(node) {
  return Boolean(node) && node.type !== 'split' && Boolean(node.panelState?.uiInvoked);
}

export function layoutHasBehaviorMetadata(layoutTree) {
  if (!layoutTree) return false;
  if (layoutTree.type !== 'split') {
    return isUiInvokedPanel(layoutTree) || hasResponsiveBehavior(layoutTree.behavior);
  }
  let holdsUiPanel = isUiInvokedPanel(layoutTree.first) || isUiInvokedPanel(layoutTree.second);
  if (!holdsUiPanel && !hasResponsiveBehavior(layoutTree.behavior)) return false;
  return layoutHasBehaviorMetadata(layoutTree.first) && layoutHasBehaviorMetadata(layoutTree.second);
}

export function layoutMatchesSection(sectionId, layoutTree, fallbackTree = getLayout(sectionId)) {
  if (!layoutTree) return false;
  if (!layoutHasBehaviorMetadata(layoutTree)) return false;
  let migration = sectionLayoutMigrations[sectionId] || {};
  let expectedPrimary = fallbackTree ? LayoutTree.getPrimaryPanelType(fallbackTree) : null;
  return LayoutTree.matchesSection(layoutTree, {
    disallowedPanelTypes: migration.disallowedPanelTypes,
    requiredPanelTypes: migration.requiredPanelTypes,
    expectedPrimary: expectedPrimary || undefined,
  });
}
