const VERDICT_REASON = {
  pendingApproval: 'pending_approval',
  blocked: 'blocked',
};

/**
 * Mark a response whose service result is a held or blocked verdict, so the caller journal records it as refused.
 * The HTTP answer itself is left to the route.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {{ok?: boolean, status?: string}|null|undefined} result
 * @returns {void}
 */
export function markVerdict(res, result) {
  if (!result || result.ok !== false) return;
  res.callerVerdict = VERDICT_REASON[result.status] ?? 'blocked';
}
