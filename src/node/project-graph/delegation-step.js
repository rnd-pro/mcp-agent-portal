// The technical context step of a delegation: which phase a run gets (orient before work, check after
// edits) and its record, with the findings added to the prompt and the `focus_graph` of the context
// package. A chat delegation gets the orient phase when it names files; a board stage gets the phase the
// policy (`modelRouting.technicalContext`) gives its stage.
import { resolveTechnicalContextPolicy } from '../resource-policy/delegation-policy.js';
import { prepareTechnicalContext } from './technical-context.js';
import { focusGraphOf, formatTechnicalContext } from './technical-findings.js';

/**
 * @param {string|null} stage the routed stage of the run, null for a chat delegation
 * @param {string[]} files the file scope of the run
 * @param {import('./technical-context.js').TechnicalContextPolicy} policy
 * @returns {'orient'|'check'|null}
 */
export function technicalContextPhase(stage, files, policy) {
  if (!policy.enabled) return null;
  if (!stage) return files.length ? 'orient' : null;
  if (policy.checkStages.includes(stage)) return 'check';
  if (policy.orientStages.includes(stage)) return 'orient';
  return null;
}

/**
 * @param {object} args the delegation arguments (prompt, cwd, stage, files, context_mode)
 * @param {object} [step]
 * @param {Record<string, object>} [step.previous] the earlier records of the work item, by phase
 * @param {string|null} [step.baseRef] what the check phase compares the checkout with
 * @param {string[]|null} [step.changed] the files the check phase reads, when the checkout also holds changes of others; null:
 *   they cannot be read now
 * @param {import('./technical-context.js').TechnicalContextPolicy} [step.policy]
 * @param {typeof prepareTechnicalContext} [step.prepare]
 * @returns {Promise<{record: object|null, prompt: string, focusGraph: object|null}>}
 */
export async function delegationTechnicalContext(args, {
  previous = {},
  baseRef = null,
  changed,
  policy = resolveTechnicalContextPolicy(),
  prepare = prepareTechnicalContext,
} = {}) {
  let files = Array.isArray(args.files) ? args.files : [];
  let phase = args.context_mode === 'off' || !args.cwd ? null : technicalContextPhase(args.stage ?? null, files, policy);
  if (!phase) {
    return {
      record: null,
      prompt: args.prompt,
      focusGraph: null,
    };
  }
  let record = await prepare({
    phase,
    checkout: args.cwd,
    entries: files,
    baseRef: baseRef ?? 'HEAD',
    changed,
    taskText: args.prompt ?? '',
    previous: previous?.[phase] ?? null,
    policy,
  });
  let focusGraph = focusGraphOf(record);
  return {
    record,
    prompt: `${args.prompt ?? ''}${formatTechnicalContext(record, { symbols: !focusGraph })}`,
    focusGraph,
  };
}
