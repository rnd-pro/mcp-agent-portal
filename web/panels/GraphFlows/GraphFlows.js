import Symbiote from '@symbiotejs/symbiote';
import { emit as dashEmit } from '../../dashboard-state.js';
import { emit as appEmit, getActiveRouteProjectId } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';
import { loadProjectGraphMetadata } from '../../common/graph-metadata.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { panelProjectId } from '../../common/workspace-scope.js';
import template from './GraphFlows.tpl.js';
import css from './GraphFlows.css.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/list';
import 'symbiote-ui/ui/layout';

function makeStoryButton(story, index, isActive) {
  let button = document.createElement('sn-list-item');
  button.className = 'flows-story';
  button.dataset.storyIndex = String(index);
  if (isActive) button.dataset.active = '';

  let title = document.createElement('span');
  title.className = 'flows-story-title';
  title.textContent = story.label;

  let desc = document.createElement('span');
  desc.className = 'flows-story-desc';
  desc.textContent = story.description;

  let count = document.createElement('span');
  count.className = 'flows-story-count';
  count.textContent = tPortal('text.beatsCount', { count: story.beats.length });

  button.replaceChildren(title, desc, count);
  return button;
}

function makeTag(tag) {
  let node = document.createElement('sn-badge');
  node.className = 'flows-tag';
  node.title = tag;
  node.textContent = tag;
  return node;
}

export class GraphFlows extends Symbiote {
  init$ = {
    stories: [],
  };

  _requests = createLatest();
  _metadata = null;
  _activeStoryIndex = -1;
  _activeBeatIndex = 0;

  initCallback() {
    this.ref.refreshBtn.onclick = () => this.loadStories();
    this.ref.prevBtn.onclick = () => this._moveBeat(-1);
    this.ref.nextBtn.onclick = () => this._moveBeat(1);
    this.ref.attachBtn.onclick = () => this._attachCurrentBeat();
    this.ref.region.addEventListener('async-state-retry', () => this.loadStories());
    this.loadStories();
  }

  destroyCallback() {
    this._requests.dispose();
  }

  // One load at a time: a reload pressed while one is pending joins it. A reload keeps the shown stories and the
  // selected story; a failed reload keeps them under a notice.
  loadStories() {
    let projectId = panelProjectId(this, getActiveRouteProjectId());
    let scope = {
      project: projectId || 'global',
      tab: 'graph',
      panel: 'graph-flows',
      operation: 'stories',
    };
    return this._requests.run(scope, async () => {
      let region = this.ref.region;
      let refresh = this.ref.refreshBtn;
      region.setAttribute('failed-text', tPortal(this._metadata ? 'flows.refreshFailed' : 'flows.loadFailed'));
      refresh.setAttribute('loading', '');
      try {
        await loadInto(region, this._requests, scope, () => loadProjectGraphMetadata(projectId), {
          clear: () => {
            this.$.stories = [];
            this._metadata = null;
            this.ref.beatPanel.hidden = true;
          },
          apply: (metadata) => this._applyMetadata(metadata),
          isEmpty: (metadata) => metadata.stories.length === 0,
        });
      } finally {
        refresh.removeAttribute('loading');
      }
    });
  }

  _applyMetadata(metadata) {
    let activeId = this.$.stories?.[this._activeStoryIndex]?.id;
    let kept = metadata.stories.findIndex((story) => story.id === activeId);
    this._metadata = metadata;
    this.$.stories = metadata.stories;
    if (kept === -1) {
      this._activeStoryIndex = metadata.stories.length > 0 ? 0 : -1;
      this._activeBeatIndex = 0;
    } else {
      this._activeStoryIndex = kept;
      this._activeBeatIndex = Math.max(0, Math.min(this._activeBeatIndex, metadata.stories[kept].beats.length - 1));
    }
    this._renderStories();
    this._renderBeat();
  }

  _renderStories() {
    let stories = this.$.stories || [];
    if (stories.length === 0) {
      this.ref.storyList.replaceChildren();
      this.ref.beatPanel.hidden = true;
      return;
    }

    let storyButtons = stories.map((story, index) => (
      makeStoryButton(story, index, index === this._activeStoryIndex)
    ));
    this.ref.storyList.replaceChildren(...storyButtons);

    this.ref.storyList.querySelectorAll('.flows-story').forEach((button) => {
      button.onclick = () => {
        this._activeStoryIndex = Number(button.dataset.storyIndex);
        this._activeBeatIndex = 0;
        this._renderStories();
        this._renderBeat();
        this._publishCurrentBeat();
      };
    });
  }

  _getCurrentStoryBeat() {
    let story = this.$.stories?.[this._activeStoryIndex] || null;
    if (!story) return { story: null, beat: null };
    let beat = story.beats[this._activeBeatIndex] || null;
    return { story, beat };
  }

  _renderBeat() {
    let { story, beat } = this._getCurrentStoryBeat();
    if (!story || !beat) {
      this.ref.beatPanel.hidden = true;
      return;
    }

    this.ref.beatPanel.hidden = false;
    this.ref.beatKicker.textContent = `${story.label} · ${this._activeBeatIndex + 1}/${story.beats.length}`;
    this.ref.beatTitle.textContent = beat.label;
    this.ref.beatNarrative.textContent = beat.narrative || story.description || '';

    let cluster = this._metadata?.clusters?.find((item) => item.id === beat.clusterId);
    let tags = [
      cluster ? tPortal('text.semanticValue', { value: cluster.label }) : '',
      beat.focusPath || '',
      ...beat.nodes,
    ].filter(Boolean);
    this.ref.beatTags.replaceChildren(...tags.map((tag) => makeTag(tag)));
  }

  _moveBeat(delta) {
    let story = this.$.stories?.[this._activeStoryIndex];
    if (!story) return;
    let next = this._activeBeatIndex + delta;
    if (next < 0) next = story.beats.length - 1;
    if (next >= story.beats.length) next = 0;
    this._activeBeatIndex = next;
    this._renderBeat();
    this._publishCurrentBeat();
  }

  _currentBeatPayload() {
    let { story, beat } = this._getCurrentStoryBeat();
    if (!story || !beat) return null;
    return {
      type: 'graph-story-beat',
      storyId: story.id,
      storyLabel: story.label,
      beatId: beat.id,
      beatLabel: beat.label,
      narrative: beat.narrative,
      nodes: beat.nodes,
      edges: beat.edges,
      clusterId: beat.clusterId,
      focusPath: beat.focusPath,
      source: 'graph-flows',
    };
  }

  _publishCurrentBeat() {
    let payload = this._currentBeatPayload();
    if (!payload) return;
    appEmit('graph-story-beat-selected', payload);
  }

  _attachCurrentBeat() {
    let payload = this._currentBeatPayload();
    if (!payload) return;
    dashEmit('graph-context-selected', payload);
  }
}

GraphFlows.template = template;
GraphFlows.rootStyles = css;
GraphFlows.reg('pg-graph-flows');

export default GraphFlows;
