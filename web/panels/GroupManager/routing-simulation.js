// What the routing preview shows for one request, from data the Portal already computed: the policy preview row of an
// agent stage or the capability route of a capability, the operation profiles and the last host sample. Pure, so the
// explanation of a verdict can be checked without a browser; nothing here starts a run or calls a model or provider.

const DIMENSIONS = [
  'cpu',
  'ramMb',
  'gpu',
  'diskMb',
];

/** @typedef {(key: string, params?: Record<string, unknown>) => string} Translate */
/** @typedef {{ key: string, text: string, variant: string }} SimulationField */
/**
 * @typedef {object} Simulation
 * @property {boolean} allowed
 * @property {SimulationField[]} fields resource, cost, isolation, permission and queue, in this order
 * @property {string[]} explanations
 */

/** @param {unknown} refusal */
function refusalText(refusal) {
  if (!refusal) return '';
  if (typeof refusal === 'string') return refusal;
  let value = /** @type {{message?: string, reason?: string, code?: string}} */ (refusal);
  return value.message || value.reason || value.code || '';
}

/**
 * Whether an operation of a profile would be admitted now, judged from the last host sample: free capacity (the light
 * lane for a light profile), exclusive keys held and operations of the same profile already waiting. An estimate; the
 * operation ledger decides when the operation asks.
 * @param {string|null|undefined} profile
 * @param {any} host the /api/runtime/host answer
 * @param {Translate} t
 * @returns {SimulationField}
 */
export function queueReadiness(profile, host, t) {
  let field = (text, variant) => ({
    key: 'queue',
    text,
    variant,
  });
  if (!profile) return field(t('simulator.queueNoProfile'), 'neutral');
  let vector = host?.policy?.profiles?.[profile];
  if (!host?.capacity || !vector) return field(t('simulator.queueUnknown'), 'neutral');
  let free = vector.light
    ? {
      ...host.capacity.free,
      ...host.capacity.laneFree,
    }
    : host.capacity.free || {};
  let reasons = DIMENSIONS
    .filter((dimension) => Number(vector[dimension] || 0) > 0 && Number(free[dimension] ?? Infinity) < Number(vector[dimension]))
    .map((dimension) => t(`simulator.reason.${dimension}`));
  for (let key of vector.exclusive || []) {
    if (host.capacity.exclusiveHeld?.[key]) reasons.push(t('simulator.reason.exclusive', { key }));
  }
  let ahead = (host.waiting || []).filter((lease) => lease.profile === profile).length;
  if (ahead) reasons.push(t('simulator.reason.ahead', { count: ahead }));
  return reasons.length
    ? field(t('simulator.queueWait', { reasons: reasons.join(', ') }), 'warning')
    : field(t('simulator.queueReady'), 'success');
}

/**
 * @param {any} host
 * @param {Translate} t
 * @returns {SimulationField}
 */
function agentAdmission(host, t) {
  if (!host?.agents) {
    return {
      key: 'queue',
      text: t('simulator.queueUnknown'),
      variant: 'neutral',
    };
  }
  let waiters = Number(host.agents.waiters) || 0;
  return {
    key: 'queue',
    text: t('simulator.queueAgents', {
      mode: host.policy?.agentAdmission || '-',
      waiters,
    }),
    variant: waiters ? 'warning' : 'success',
  };
}

/**
 * Recent operations refused because this host has no backend for their isolation mode.
 * @param {any} host
 * @param {string} mode
 * @returns {string[]}
 */
export function isolationRefusals(host, mode) {
  return (host?.history || [])
    .filter((entry) => entry.exitReason === 'refused_isolation' && entry.isolation?.required === mode && entry.isolation?.detail)
    .map((entry) => entry.isolation.detail);
}

/**
 * The route of one agent stage from a /api/settings/resource-policy/preview row.
 * @param {any} row
 * @param {any} host
 * @param {Translate} t
 * @returns {Simulation}
 */
export function stageSimulation(row, host, t) {
  let allowed = row.allowed !== false;
  let sources = row.sources || {};
  let permission = [t('simulator.toolMode', { mode: row.approvalMode || '-' })];
  if (row.readOnly) permission.push(t('simulator.readOnly'));
  return {
    allowed,
    fields: [
      {
        key: 'resource',
        text: row.model ? [t('simulator.modelOn', {
          model: row.model,
          provider: row.provider,
        }), row.reasoningEffort ? t('simulator.effortCeiling', { effort: row.reasoningEffort }) : ''].filter(Boolean).join(', ') : t('simulator.none'),
        variant: row.model ? 'neutral' : 'error',
      },
      {
        key: 'cost',
        text: t('simulator.tierCost', {
          tier: row.tier || '-',
          maxTier: row.maxTier || '-',
        }),
        variant: 'neutral',
      },
      {
        key: 'isolation',
        text: t('simulator.stageIsolation'),
        variant: 'neutral',
      },
      {
        key: 'permission',
        text: permission.join(', '),
        variant: allowed ? 'success' : 'error',
      },
      agentAdmission(host, t),
    ],
    explanations: [
      refusalText(row.refusal),
      row.reason || '',
      t('simulator.sources', {
        tier: sources.tier || '-',
        model: sources.model || '-',
        approvalMode: sources.approvalMode || '-',
      }),
    ].filter(Boolean),
  };
}

/**
 * The route of one capability from a /api/settings/capabilities/preview row and its resources.
 * @param {any} row
 * @param {any[]} resources
 * @param {Record<string, any>} profiles effective operation profiles (/api/settings/host-resources)
 * @param {any} host
 * @param {Translate} t
 * @returns {Simulation}
 */
export function capabilitySimulation(row, resources, profiles, host, t) {
  let allowed = row.allowed === true;
  let resource = resources.find((item) => item.id === row.resource) || null;
  let profile = resource?.operationProfile || null;
  let mode = profile ? profiles?.[profile]?.isolation || null : null;
  let refusal = row.refusal || null;
  let roles = row.ceilings?.roles;
  let permission = [
    roles?.length ? t('simulator.rolesOnly', { roles: roles.join(', ') }) : t('simulator.anyRoleAllowed'),
    t('simulator.effects', { effect: row.effect || '-' }),
  ];
  let explanations = [refusalText(refusal), ...(row.notes || [])];
  for (let candidate of row.candidates || []) {
    if (!candidate.accepted && candidate.reasons?.length) explanations.push(`${candidate.resource}: ${candidate.reasons.join('; ')}`);
  }
  if (mode === 'sandbox') {
    let detail = isolationRefusals(host, 'sandbox')[0];
    if (detail) explanations.push(t('simulator.sandboxRefused', { detail }));
  }
  return {
    allowed,
    fields: [
      {
        key: 'resource',
        text: row.resource ? t('simulator.resourceOf', {
          resource: [row.resource, row.model].filter(Boolean).join(' '),
          kind: row.kind || '-',
        }) : t('simulator.none'),
        variant: row.resource ? 'neutral' : 'error',
      },
      {
        key: 'cost',
        text: row.cost ? t('simulator.capabilityCost', {
          cost: row.cost,
          ceiling: row.ceilings?.maxCost || '-',
        }) : t('simulator.none'),
        variant: refusal?.code === 'paid_not_authorized' ? 'error' : 'neutral',
      },
      {
        key: 'isolation',
        text: mode ? t('simulator.profileIsolation', {
          mode: t(`isolationView.mode.${mode}`),
          profile,
        }) : t('simulator.noProfile'),
        variant: mode === 'sandbox' && isolationRefusals(host, 'sandbox').length ? 'warning' : 'neutral',
      },
      {
        key: 'permission',
        text: permission.join(', '),
        variant: refusal?.code === 'permission_denied' ? 'error' : 'success',
      },
      queueReadiness(profile, host, t),
    ],
    explanations: explanations.filter(Boolean),
  };
}
