// Columns of the resource editor's preview tables and the delegation limit inputs of its form.
import { tPortal } from '../../common/localization.js';

export const PREVIEW_COLUMNS = [
  {
    key: 'stage',
    label: 'Stage',
  },
  {
    key: 'provider',
    label: 'Provider',
  },
  {
    key: 'model',
    label: 'Model',
  },
  {
    key: 'tier',
    label: 'Tier',
  },
  {
    key: 'ceiling',
    label: 'Ceiling (tier / tools)',
  },
  {
    key: 'limits',
    label: 'Soft / hard limit',
  },
  {
    key: 'sources',
    label: 'Set by a layer below global',
  },
  {
    key: 'consultation',
    label: tPortal('policy.consultations.previewColumn'),
  },
  // Pinned, so the verdict stays in view when a narrow window scrolls the table.
  {
    key: 'verdict',
    label: 'Launch check',
    pinned: 'right',
    width: 220,
  },
];

export const DELEGATION_COLUMNS = [
  {
    key: 'key',
    label: 'Limit',
  },
  {
    key: 'value',
    label: 'Value',
  },
  {
    key: 'source',
    label: 'Set by',
  },
  {
    key: 'enforcement',
    label: 'Enforcement',
  },
  {
    key: 'at',
    label: 'Where',
  },
];
export const RUN_LIMIT_COLUMNS = [
  {
    key: 'path',
    label: 'Launch path',
  },
  {
    key: 'stage',
    label: 'Stage',
  },
  {
    key: 'limits',
    label: 'Soft / hard limit',
  },
  {
    key: 'source',
    label: 'Set by',
  },
  {
    key: 'countsFrom',
    label: 'Counts from',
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
