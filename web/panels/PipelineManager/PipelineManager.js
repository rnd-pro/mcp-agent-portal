import { Symbiote } from '@symbiotejs/symbiote';
import { mcpCall } from '../../common/mcp-call.js';
import { createLatest } from '../../common/request-scope.js';
import { tPortal } from '../../common/localization.js';
import template from './PipelineManager.tpl.js';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/list';
import css from './PipelineManager.css.js';
import './PipelineItem.js';
import './PipelineStep.js';

export class PipelineManager extends Symbiote {
  init$ = {
    pipelines: [],
    steps: [],
    selectedPipelineId: null,
    selectedPipelineName: '',
    selectedPipelineDescription: '',
    hasDetail: false,
    hasPipelineDetail: false,
    hasCreateDetail: false,
    hasSteps: false,
    mainEmptyText: tPortal('text.selectPipelineOrCreate'),
    runningPipeline: false,
  };

  _pipelines = [];
  _runs = createLatest();

  initCallback() {
    this.ref.refreshBtn.onclick = () => this.loadPipelines();
    this.ref.newBtn.onclick = () => this.showCreateForm();
    this.addEventListener('pipeline-item-select', (event) => {
      this._selectPipeline(event.detail?.name);
    });
    
    this.loadPipelines();
  }

  _mcpCall(toolName, args = {}) {
    return mcpCall('agent-pool', toolName, args);
  }

  async loadPipelines() {
    try {
      this.$.pipelines = [];
      this._setPipelineState(tPortal('text.loadingDots'));
      
      let data = await this._mcpCall('list_pipelines', { json: true });
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch(e){ data = []; }
      }
      
      this._pipelines = Array.isArray(data) ? data : [];
      this.renderSidebar();
    } catch (err) {
      console.error('Failed to load pipelines:', err);
      this.$.pipelines = [];
      this._setPipelineState(tPortal('text.errorWithMessage', { message: err.message }), true);
    }
  }

  renderSidebar() {
    this.ref.pipelineState.hidden = true;
    
    let pipelines = this._pipelines;
    if (!pipelines || pipelines.length === 0) {
      this.$.pipelines = [];
      this._setPipelineState(tPortal('text.noPipelinesFound'));
      return;
    }
    
    this.$.pipelines = pipelines.map((pipeline) => ({
      name: pipeline.name,
      isActive: this.$.selectedPipelineId === pipeline.name,
    }));
  }

  _selectPipeline(pipelineId) {
    let pipeline = this._pipelines.find((item) => item.name === pipelineId);
    if (!pipeline) return;
    this.$.selectedPipelineId = pipeline.name;
    this.renderSidebar();
    this.showPipelineDetails(pipeline);
  }

  showPipelineDetails(pipeline) {
    let steps = Array.isArray(pipeline.steps) ? pipeline.steps : [];
    this.set$({
      hasDetail: true,
      hasPipelineDetail: true,
      hasCreateDetail: false,
      selectedPipelineName: pipeline.name ?? '',
      selectedPipelineDescription: tPortal('text.stepsOnError', {
        steps: steps.length,
        onError: pipeline.on_error || 'stop',
      }),
      hasSteps: steps.length > 0,
      steps: steps.map((step) => ({
        name: step.name ?? '',
        prompt: step.prompt || '',
        triggerText: step.trigger ? tPortal('text.triggerValue', { value: step.trigger }) : '',
        skillText: step.skill ? tPortal('text.skillValue', { value: step.skill }) : '',
        timeoutText: step.timeout ? tPortal('text.timeoutSeconds', { value: step.timeout }) : '',
        maxBouncesText: step.max_bounces ? tPortal('text.maxBouncesValue', { value: step.max_bounces }) : '',
      })),
    });
  }

  showCreateForm() {
    this.$.selectedPipelineId = null;
    this.renderSidebar();
    this.set$({
      hasDetail: true,
      hasPipelineDetail: false,
      hasCreateDetail: true,
      selectedPipelineName: tPortal('text.createNewPipeline'),
      selectedPipelineDescription: '',
      hasSteps: false,
      steps: [],
    });
  }

  _setPipelineState(message, isError = false) {
    this.ref.pipelineState.hidden = false;
    this.ref.pipelineState.textContent = message;
    if (isError) {
      this.ref.pipelineState.setAttribute('variant', 'error');
    } else {
      this.ref.pipelineState.removeAttribute('variant');
    }
  }

  // A second press while the pool starts the run sends nothing: one run per press, the button busy until the answer.
  runSelectedPipeline() {
    let pipelineId = this.$.selectedPipelineId;
    if (!pipelineId) return;
    return this._runs.run({
      project: 'global',
      tab: 'pipelines',
      panel: 'pipeline-manager',
      operation: 'run',
    }, async () => {
      this.$.runningPipeline = true;
      try {
        await this._mcpCall('run_pipeline', { pipeline_id: pipelineId });
        alert(tPortal('text.pipelineStarted', { name: pipelineId }));
      } catch (err) {
        alert(tPortal('text.pipelineStartFailed', { message: err.message }));
      } finally {
        this.$.runningPipeline = false;
      }
    });
  }
}

PipelineManager.template = template;
PipelineManager.rootStyles = cssShared + css;
PipelineManager.reg('pg-pipeline-mgr');

export default PipelineManager;
