// Columns of the resource editor's preview tables and the delegation limit inputs of its form.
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
    key: 'verdict',
    label: 'Launch check',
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
// The delegation limit inputs of the form, by their `delegation.<key>` field.
export const DELEGATION_INPUTS = [
  'maxDepth',
  'maxChildren',
  'maxRuns',
  'maxRetries',
  'maxConsultations',
  'maxSpendUsd',
];
