// Columns of the resource editor's preview tables and the delegation limit inputs of its form.
import { tPortal } from '../../common/localization.js';

// Stage and Launch check are pinned on the left, so a narrow window scrolls only the detail columns under them and
// nothing is covered before the table scrolls. Stage has a width because the next pinned column is offset by it.
// The model column carries its tier, so the table stays one column narrower.
export const PREVIEW_COLUMNS = [
  {
    key: 'stage',
    label: tPortal('policyView.column.stage'),
    pinned: 'left',
    width: 96,
  },
  {
    key: 'provider',
    label: tPortal('policyView.column.provider'),
  },
  {
    key: 'model',
    label: tPortal('policyView.column.modelTier'),
  },
  {
    key: 'ceiling',
    label: tPortal('policyView.column.ceiling'),
  },
  {
    key: 'limits',
    label: tPortal('policyView.column.limits'),
  },
  {
    key: 'sources',
    label: tPortal('policyView.column.sources'),
  },
  {
    key: 'consultation',
    label: tPortal('policy.consultations.previewColumn'),
  },
  {
    key: 'verdict',
    label: tPortal('policyView.column.verdict'),
    pinned: 'left',
  },
];

export const DELEGATION_COLUMNS = [
  {
    key: 'key',
    label: tPortal('policyView.column.limit'),
  },
  {
    key: 'value',
    label: tPortal('policyView.column.value'),
  },
  {
    key: 'source',
    label: tPortal('policyView.column.setBy'),
  },
  {
    key: 'enforcement',
    label: tPortal('policyView.column.enforcement'),
  },
  {
    key: 'at',
    label: tPortal('policyView.column.where'),
  },
];
export const RUN_LIMIT_COLUMNS = [
  {
    key: 'path',
    label: tPortal('policyView.column.launchPath'),
  },
  {
    key: 'stage',
    label: tPortal('policyView.column.stage'),
  },
  {
    key: 'limits',
    label: tPortal('policyView.column.limits'),
  },
  {
    key: 'source',
    label: tPortal('policyView.column.setBy'),
  },
  {
    key: 'countsFrom',
    label: tPortal('policyView.column.countsFrom'),
  },
];
// The launch paths of the run limit table (run-limit-map.js) and when their limits start counting.
export const LAUNCH_PATH_LABELS = {
  board_context: 'Board: context',
  board_scope: 'Board: scope',
  project_orchestrator_turn: 'Board: orchestrate (project orchestrator turn)',
  board_execute: 'Board: execute',
  board_audit: 'Board: audit',
  board_publish: 'Board: publish',
  chat_delegation: 'Chat delegation',
  direct_chat_adapter: 'Direct chat adapter',
  peer_consultation: 'Peer consultation',
  schedule: 'Schedule',
  pipeline_step: 'Pipeline step',
};
export const COUNTS_FROM_LABELS = {
  process_start: 'process start; queue waits excluded',
};
// The delegation limit inputs of the form, by their `delegation.<key>` field.
export const DELEGATION_INPUTS = [
  'maxDepth',
  'maxChildren',
  'maxRuns',
  'maxRetries',
  'maxConsultations',
  'maxSpendUsd',
];
