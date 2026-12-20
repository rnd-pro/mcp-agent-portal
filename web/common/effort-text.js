import { tPortal } from './localization.js';

// The reasoning effort of a run in words, shared by the card views and the process graph.

function asText(value) {
  return String(value ?? '').trim();
}

/**
 * The requested and the effective reasoning effort of a run, labelled apart. The effective value is the one
 * the runner reported; where it reported none the text says so and never repeats the requested value.
 * @param {{requested?: string|null, effective?: string|null, source?: string|null, mismatch?: boolean}|null|undefined} effort
 * @returns {string[]}
 */
export function effortParts(effort) {
  let requested = asText(effort?.requested);
  let effective = asText(effort?.effective);
  if (!requested && !effective) return [];
  return [
    requested ? tPortal('workflow.route.effort', { effort: requested }) : '',
    requested && asText(effort?.source) ? tPortal('workflow.route.effortSource', { source: effort.source }) : '',
    effective ? tPortal('workflow.route.effortEffective', { effort: effective }) : tPortal('workflow.route.effortNotReported'),
    effort?.mismatch ? tPortal('workflow.route.effortDiffers') : '',
  ].filter(Boolean);
}

/**
 * The short effort of a chip or a run row. A value only requested says so, an effective one stands alone,
 * and a run that used another effort than requested shows both.
 * @param {{requested?: string|null, effective?: string|null, mismatch?: boolean}|null|undefined} effort
 * @returns {string}
 */
export function effortLabel(effort) {
  let requested = asText(effort?.requested);
  let effective = asText(effort?.effective);
  if (effort?.mismatch) return `${requested} → ${effective}`;
  if (effective) return effective;
  return requested ? tPortal('workflow.route.effort', { effort: requested }) : '';
}
