import { tPortal } from '../../common/localization.js';
import { aggregateTreeUsage, cardEvidence, cardUsageShares, cardWorkMetrics, executionTree, routingDecisions } from '../../../src/iso/workflow-card-facts.js';
import { checklistCounters } from '../../../src/iso/workflow-checklist.js';
import { formatTokens } from './workflow-card-telemetry.js';

// The inspector's measured facts of a card: its execution tree with its nodes, own and tree usage, subscription usage
// apart from the API-equivalent cost, time, attempts, rework, first-pass acceptance, owner
// interventions, role and skills, every routing decision with its reason, the wait class, the
// independent audit, the evidence references and a handoff. Rows only; the execution section renders them.

// The raw card of a hydrated selection is the face card's (its metadata trimmed); the hydrated
// metadata merges the full detail under the face, so it is the one to read.
function plainCard(card) {
  let raw = card.raw ?? card;
  return {
    ...raw,
    metadata: card.metadata ?? raw.metadata,
    workReviewFacts: card.workReviewFacts ?? raw.workReviewFacts,
    runs: (Array.isArray(card.runs) ? card.runs : []).map(run => run?.raw ?? run),
    events: (Array.isArray(card.events) ? card.events : []).map(event => event?.raw ?? event),
    childCardIds: Array.isArray(card.childCardIds) ? card.childCardIds : [],
  };
}

function formatMs(ms) {
  if (!Number.isFinite(ms)) return '-';
  let s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  let m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function firstPassText(value) {
  if (value === null) return tPortal('inspector.firstPass.unknown');
  return tPortal(value ? 'inspector.firstPass.yes' : 'inspector.firstPass.no');
}

// Shown on every card of a board that has the setting, on or off, so that cards can be compared.
function checklistLoopRow(card) {
  let counters = checklistCounters(card);
  let returns = Object.entries(counters.returns)
    .map(([reason, count]) => `${tPortal(`inspector.checklistReason.${reason}`)} ${count}`)
    .join(', ');
  return {
    key: 'checklistLoop',
    label: tPortal('inspector.checklistLoop'),
    value: tPortal('inspector.checklistLoopValue', {
      ...counters,
      returns: returns || '0',
      tokens: formatTokens(counters.tokens) || '0',
      cost: counters.cost === null ? '-' : `$${counters.cost.toFixed(2)}`,
    }),
  };
}

// What the newest run can call by its tool record, and what is wrong with the allowed tools of its role.
function toolRows(scope, folderCheck) {
  let { providers = [], warnings = [] } = scope?.tools ?? {};
  warnings = [
    ...warnings,
    ...Object.entries({
      folder_changed: folderCheck?.changed,
      folder_unchecked: folderCheck?.unchecked,
    }).flatMap(([code, names]) => (names ?? []).map(name => ({
      code,
      name,
    }))),
  ];
  let rows = providers.map(item => ({
    key: `tools:${item.provider}`,
    label: tPortal('inspector.tools'),
    value: [
      tPortal('inspector.toolsCallable', {
        provider: item.provider,
        count: item.callable.length,
      }),
      ...item.refused.map(group => tPortal('inspector.toolsRefused', {
        count: group.count,
        layer: tPortal(`inspector.toolLayer.${group.layer}`),
      })),
    ].join('\n'),
    title: item.callable.join(', '),
  }));
  if (warnings.length) {
    rows.push({
      key: 'toolWarnings',
      label: tPortal('inspector.toolWarnings'),
      value: warnings.map(warning => tPortal(`inspector.toolWarning.${warning.code}`, {
        name: warning.name,
        layer: warning.layer ? tPortal(`inspector.toolLayer.${warning.layer}`) : '',
      })).join('\n'),
      kind: 'warning',
    });
  }
  if (scope?.folders?.length) {
    rows.push({
      key: 'readFolders',
      label: tPortal('inspector.readFolders'),
      value: scope.folders.join('\n'),
    });
  }
  return rows;
}

/**
 * @param {object} card normalized (hydrated) card
 * @param {object|null} board normalized board
 * @param {{now?: number}} [options]
 * @returns {{key: string, label: string, value: string, kind?: string}[]}
 */
export function createInspectorFactRows(card = {}, board = null, { now = Date.now() } = {}) {
  let plain = plainCard(card);
  let boardCards = Array.isArray(board?.cards) ? board.cards : [];
  let cardsById = new Map(boardCards.map(item => [
    item.id,
    plainCard(item),
  ]));
  let shownColumns = new Map(boardCards.map(item => [
    item.id,
    item.displayColumnId,
  ]));
  // A face card carries only its newest run: its own shares come from the server's projection.
  let sharesOf = item => (item.id === plain.id ? cardUsageShares(item.runs) : item.usageShares ?? cardUsageShares(item.runs));
  let rows = [];
  let tree = executionTree(plain, cardsById);
  rows.push({
    key: 'tree',
    label: tPortal('inspector.tree'),
    value: tPortal('inspector.treeValue', {
      children: tree.children.length,
      subagents: tree.subagents,
      consultations: tree.consultations,
    }),
  });
  let nodes = [
    ...tree.children.map(child => tPortal('inspector.node.child', {
      indent: '  '.repeat(child.depth - 1),
      title: child.title,
      column: shownColumns.get(child.id) ?? child.columnId ?? '-',
    })),
    ...tree.runNodes.map(node => tPortal(`inspector.node.${node.kind}`, {
      id: node.id,
      type: node.type ?? '-',
      stage: node.stage ?? '-',
      description: node.description ?? '-',
      tokens: formatTokens(node.tokens) || '0',
    })),
  ];
  if (nodes.length) {
    rows.push({
      key: 'treeNodes',
      label: tPortal('inspector.treeNodes'),
      value: nodes.join('\n'),
    });
  }
  let usage = aggregateTreeUsage(plain, cardsById, sharesOf);
  if (usage.total.runs) {
    rows.push({
      key: 'treeUsage',
      label: tPortal('inspector.treeUsage'),
      value: tPortal('inspector.treeUsageValue', {
        own: formatTokens(usage.own.tokens) || '0',
        total: formatTokens(usage.total.tokens) || '0',
        cards: usage.cards,
        preparation: formatTokens(usage.own.preparationTokens) || '0',
        orchestration: formatTokens(usage.own.orchestration) || '0',
      }),
    });
    rows.push({
      key: 'billing',
      label: tPortal('inspector.billing'),
      value: tPortal('inspector.billingValue', {
        subscription: formatTokens(usage.total.subscriptionTokens) || '0',
        api: formatTokens(usage.total.otherBillingTokens) || '0',
        unknown: formatTokens(usage.total.unknownBillingTokens) || '0',
        cost: usage.total.cost === null ? '-' : `$${usage.total.cost.toFixed(2)}`,
      }),
    });
  }
  let audit = plain.metadata?.independentAudit ?? null;
  let metrics = cardWorkMetrics(plain, { now });
  rows.push({
    key: 'time',
    label: tPortal('inspector.time'),
    value: tPortal('inspector.timeValue', {
      active: formatMs(metrics.activeMs),
      waiting: formatMs(metrics.waitingMs),
    }),
  });
  rows.push({
    key: 'stageTime',
    label: tPortal('inspector.stageTime'),
    value: tPortal('inspector.stageTimeValue', {
      execute: formatMs(metrics.executeMs),
      audit: formatMs(metrics.auditMs),
    }),
  });
  rows.push({
    key: 'attempts',
    label: tPortal('inspector.attempts'),
    value: tPortal('inspector.attemptsValue', {
      attempts: metrics.attempts,
      rework: metrics.reworkCycles,
      firstPass: firstPassText(metrics.firstPassAccepted),
    }),
  });
  if (board?.automation?.checklistLoop) rows.push(checklistLoopRow(plain));
  rows.push({
    key: 'interventions',
    label: tPortal('inspector.interventions'),
    value: tPortal('inspector.interventionsValue', {
      total: metrics.interventions,
      commands: metrics.ownerCommands,
      decisions: metrics.answeredDecisions,
    }),
    title: tPortal('inspector.interventionsTitle'),
  });
  let preparation = plain.runs.map(run => run.preparation).filter(Boolean).at(-1);
  if (preparation) {
    rows.push({
      key: 'skills',
      label: tPortal('inspector.skills'),
      value: tPortal('inspector.skillsValue', {
        role: preparation.role ?? '-',
        skills: [...(preparation.skills?.mandatory ?? []), ...(preparation.skills?.selected ?? [])].join(', ') || '-',
        revision: preparation.contextRevision ?? '-',
      }),
      title: tPortal('inspector.skillsTitle'),
    });
    let revisions = Object.entries(preparation.revisions ?? {});
    if (revisions.length) {
      rows.push({
        key: 'revisions',
        label: tPortal('inspector.revisions'),
        value: revisions.map(([source, revision]) => `${source} @ ${revision}`).join('\n'),
        title: tPortal('inspector.revisionsTitle'),
      });
    }
    rows.push(...toolRows(preparation.scope, plain.runs.findLast(run => run.folderCheck)?.folderCheck));
  }
  let decisions = routingDecisions(plain);
  if (decisions.length) {
    rows.push({
      key: 'routingDecisions',
      label: tPortal('inspector.routingDecisions'),
      value: decisions.map(item => [
        item.stage,
        item.model,
        item.tier,
        item.readOnly ? tPortal('inspector.readOnly') : '',
        item.reason,
        item.authorization ? tPortal('inspector.routingApproval', {
          source: item.authorization.source ?? '-',
          approvedBy: item.authorization.approvedBy,
          reason: [item.authorization.reason, item.authorization.decision].filter(Boolean).join(' · '),
        }) : '',
      ].filter(Boolean).join(' · ')).join('\n'),
    });
  }
  if (card.waiting?.waitClass) {
    rows.push({
      key: 'waitClass',
      label: tPortal('inspector.waitClassLabel'),
      value: tPortal(`inspector.waitClass.${card.waiting.waitClass}`),
    });
  }
  if (audit) {
    rows.push({
      key: 'independentAudit',
      label: tPortal('inspector.independentAudit'),
      value: tPortal('inspector.independentAuditValue', {
        status: tPortal(`inspector.auditStatus.${audit.status}`),
        reviewer: audit.reviewer ?? '-',
        attempts: audit.attempts ?? 1,
        artifacts: audit.artifactRevision ?? '-',
      }),
      kind: audit.status === 'approved' ? 'state' : 'warning',
    });
  }
  let evidence = cardEvidence(plain);
  if (evidence.length) {
    rows.push({
      key: 'evidence',
      label: tPortal('inspector.evidence'),
      value: evidence.map(item => [
        tPortal(`inspector.evidenceKind.${item.kind}`),
        item.ref,
        item.detail,
      ].filter(Boolean).join(' · ')).join('\n'),
    });
  }
  let handoff = plain.metadata?.handoff ?? null;
  if (handoff) {
    rows.push({
      key: 'handoff',
      label: tPortal('inspector.handoff'),
      value: tPortal('inspector.handoffValue', {
        from: handoff.from ?? '-',
        to: handoff.to,
        phase: tPortal(`inspector.handoffPhase.${handoff.phase}`),
      }),
      kind: handoff.phase === 'stopping' ? 'warning' : 'state',
    });
  }
  return rows;
}
