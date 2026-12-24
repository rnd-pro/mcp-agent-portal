const APPROVAL_ORDER = Object.freeze(['plan', 'auto_edit', 'yolo']);

/**
 * Rank of an approval mode, or -1 when unknown.
 * @param {string|null|undefined} mode
 * @returns {number}
 */
export function approvalRank(mode) {
  return APPROVAL_ORDER.indexOf(mode);
}

/**
 * Whether a child card's limit values stay within its limits. Omitted values inherit and always pass. An approval
 * mode passes when it is not above the ceiling, the parent's own mode or else the policy ceiling of the execute
 * stage; a resource group passes only when it equals the effective group of the parent.
 *
 * @param {object} input
 * @param {{approvalMode?: string|null, resourceGroup?: string|null}} input.parent
 * @param {string|null} input.policyMode policy ceiling of the execute stage
 * @param {string|null} input.activeGroup host active resource group
 * @param {{approvalMode?: string|null, resourceGroup?: string|null}} input.child values the agent supplied
 * @returns {{ok: true}|{ok: false, field: string, given: string, allowed: string}}
 */
export function childLimitRefusal({ parent, policyMode = null, activeGroup, child }) {
  let ceilingMode = parent?.approvalMode ?? policyMode ?? null;
  if (child.approvalMode) {
    let within = ceilingMode !== null
      && approvalRank(child.approvalMode) >= 0
      && approvalRank(child.approvalMode) <= approvalRank(ceilingMode);
    if (!within) {
      return {
        ok: false,
        field: 'approvalMode',
        given: child.approvalMode,
        allowed: ceilingMode ?? 'none',
      };
    }
  }
  let effectiveGroup = parent?.resourceGroup ?? activeGroup ?? null;
  if (child.resourceGroup && child.resourceGroup !== effectiveGroup) {
    return {
      ok: false,
      field: 'resourceGroup',
      given: child.resourceGroup,
      allowed: effectiveGroup ?? 'none',
    };
  }
  return { ok: true };
}

/**
 * The stricter of the known approval modes; an unknown value never wins over a known one.
 * @param {Array<string|null|undefined>} modes
 * @returns {string|null}
 */
export function strictestMode(modes) {
  let known = modes.filter(mode => approvalRank(mode) >= 0);
  if (known.length === 0) return null;
  return known.reduce((strictest, mode) => (approvalRank(mode) < approvalRank(strictest) ? mode : strictest));
}

/**
 * Whether a child card's explicit runtime route stays on the parent's own route. A child that sets neither provider
 * nor model inherits the active group and passes. Otherwise the child must repeat the parent's full pair, because a
 * provider alone would select another model, and a parent without a route permits no child route.
 *
 * @param {object} input
 * @param {{provider?: string|null, model?: string|null}} input.parent
 * @param {{provider?: string|null, model?: string|null}} input.child values the agent supplied
 * @returns {{ok: true}|{ok: false, field: string}}
 */
export function childRouteRefusal({ parent, child }) {
  let parentProvider = parent?.provider ?? null;
  let parentModel = parent?.model ?? null;
  let childProvider = child?.provider ?? null;
  let childModel = child?.model ?? null;
  if (childProvider === null && childModel === null) return { ok: true };
  if (childProvider !== null && childProvider !== parentProvider) return { ok: false, field: 'provider' };
  if (childModel !== null && childModel !== parentModel) return { ok: false, field: 'model' };
  if (childProvider !== parentProvider) return { ok: false, field: 'provider' };
  if (childModel !== parentModel) return { ok: false, field: 'model' };
  return { ok: true };
}

const OMITTED_LIMIT_TEXT = Object.freeze(new Set(['', 'none', 'false', '0']));

/**
 * The text of a supplied limit value, or null when the value counts as omitted. `false`, `0`, empty text, `none`
 * and null never name a limit, so they inherit and never widen the value a card has.
 * @param {unknown} value
 * @returns {string|null}
 */
export function limitText(value) {
  if (value === undefined || value === null || value === false || value === 0) return null;
  let text = String(value).trim();
  return OMITTED_LIMIT_TEXT.has(text) ? null : text;
}

/**
 * The limits a child stores for itself: the stricter approval mode of its own values and the inherited parent
 * values, and the first resource group named by the child, else the inherited group.
 *
 * @param {object} input
 * @param {{approvalMode?: string|null, resourceGroup?: string|null}} input.child values the child names itself
 * @param {{approvalMode?: string|null, resourceGroup?: string|null}} input.parent card-level values of the parent
 * @returns {{approvalMode: string|null, resourceGroup: string|null}}
 */
export function inheritedChildLimits({ child, parent }) {
  return {
    approvalMode: strictestMode([limitText(child?.approvalMode), limitText(parent?.approvalMode)]),
    resourceGroup: limitText(child?.resourceGroup) ?? limitText(parent?.resourceGroup),
  };
}
