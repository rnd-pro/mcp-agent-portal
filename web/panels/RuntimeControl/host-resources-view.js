import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { tPortal } from '../../common/localization.js';
import { summaryCardData, detailCardData } from './RuntimeCards.js';
import { renderTrends, renderProcessTree, focusLease } from './host-monitor.js';

const STATE_VARIANTS = {
  waiting: 'waiting',
  orphaned: 'warning',
  cleanup: 'waiting',
};

const EXIT_VARIANTS = {
  success: '',
  duplicate_finished: '',
  cancelled: 'waiting',
  cancelled_waiting: 'waiting',
  idle_timeout: 'waiting',
  orphan_ended: 'warning',
  holder_lost: 'warning',
  abandoned_granted: 'warning',
  abandoned_waiting: 'warning',
  refused_isolation: 'warning',
};

function isKnown(signal) {
  return Boolean(signal) && signal.missing === null && Number.isFinite(signal.value);
}

function formatMb(mb) {
  if (!Number.isFinite(mb)) return '-';
  if (Math.abs(mb) >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatCores(value) {
  return Number.isFinite(value) ? value.toFixed(1) : '-';
}

function signalText(signal, format) {
  return isKnown(signal) ? format(signal.value) : '-';
}

function joinOrDash(values) {
  return values.length ? values.join(', ') : '-';
}

function formatTime(ms) {
  return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : '-';
}

function formatMs(ms) {
  if (!Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  let seconds = ms / 1000;
  let days = Math.floor(seconds / 86400);
  let hours = Math.floor((seconds % 86400) / 3600);
  let minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/**
 * Renders the read-only host resources section of Runtime Control.
 */
export class HostResourcesView extends Symbiote {
  init$ = {
    sampledText: '',
    summaryCards: [],
    notesText: '',
    hideNotes: true,
    queueItems: [],
    queueEmptyText: '',
    hideQueueEmpty: true,
    leaseItems: [],
    leasesEmptyText: '',
    hideLeasesEmpty: true,
    historyItems: [],
    historyEmptyText: '',
    hideHistoryEmpty: true,
  };

  /**
   * @param {{data?: any, error?: string, history?: Record<string, any>[]}} host
   * @param {Record<string, any>[]} [instances]
   */
  renderSnapshot(host, instances) {
    this._renderHost(host?.data, host?.error || '');
    if (host?.error && host?.data) {
      this.$.notesText = tPortal('monitor.stale', { error: host.error });
      this.$.hideNotes = false;
    }
    if (this.ref.hostTrends) renderTrends(this.ref.hostTrends, host?.history || []);
    if (this.ref.processes) renderProcessTree(this.ref.processes, host?.data, instances);
  }

  /**
   * @param {string} leaseId
   * @returns {boolean}
   */
  focusLease(leaseId) {
    if (!this.ref.processes) return false;
    return focusLease(this.ref.processes, leaseId);
  }

  _renderHost(snapshot, error = '') {
    if (!snapshot?.ok) {
      let message = tPortal('host.unavailable', { error: snapshot?.error || error || '-' });
      this.$.summaryCards = [];
      this.$.notesText = message;
      this.$.hideNotes = !message;
      this.$.sampledText = '';
      this.$.queueItems = [];
      this.$.hideQueueEmpty = true;
      this.$.leaseItems = [];
      this.$.hideLeasesEmpty = true;
      this.$.historyItems = [];
      this.$.hideHistoryEmpty = true;
      return;
    }
    let now = Date.now();
    this.$.sampledText = tPortal(snapshot.signals?.platform === 'injected' ? 'host.sampledInjected' : 'host.sampled', {
      time: new Date(snapshot.sampledAt).toLocaleTimeString(),
      mode: snapshot.policy?.agentAdmission ?? '-',
    });
    this.$.summaryCards = this._summaryCards(snapshot);
    let notes = this._capacityNotes(snapshot.capacity, snapshot.modes);
    this.$.notesText = notes;
    this.$.hideNotes = !notes;
    this._setList('queue', snapshot.waiting, lease => this._queueCard(lease, now), 'host.queueEmpty');
    this._setList('leases', snapshot.leases, lease => this._leaseCard(lease, now), 'host.leasesEmpty');
    this._setList('history', snapshot.history, entry => this._historyCard(entry, now), 'host.historyEmpty');
  }

  _setList(kind, items, toCard, emptyKey) {
    let listKey = kind === 'leases' ? 'leaseItems' : `${kind}Items`;
    let emptyTextKey = `${kind}EmptyText`;
    let hideKey = `hide${kind[0].toUpperCase()}${kind.slice(1)}Empty`;
    if (!items?.length) {
      this.$[listKey] = [];
      this.$[emptyTextKey] = tPortal(emptyKey);
      this.$[hideKey] = false;
      return;
    }
    this.$[emptyTextKey] = '';
    this.$[hideKey] = true;
    this.$[listKey] = items.map(toCard);
  }

  _missingNote(signal, note) {
    if (isKnown(signal)) return note;
    return tPortal('host.missing', { reason: signal?.missing ?? '-' });
  }

  _pressureCard(signal, threshold) {
    let level = signal?.unit === 'level';
    let value = signalText(signal, reading => level ? String(reading) : [reading, signal.unit].join(' ').trim());
    let note = level ? tPortal('host.pressureNote', { threshold: threshold ?? '-' }) : tPortal('host.pressureTime');
    return summaryCardData(tPortal('host.pressure'), value, this._missingNote(signal, note));
  }

  _summaryCards(snapshot) {
    let { capacity, agents } = snapshot;
    let signals = { ...snapshot.signals };
    for (let name of ['cpu', 'memory', 'swap', 'gpu', 'disk']) signals[name] ??= {};
    let swapRate = signals.swap.swapOutsPerSec;
    return [
      summaryCardData(tPortal('host.cpuLoad'), signalText(signals.cpu.load1m, value => value.toFixed(2)), this._missingNote(signals.cpu.load1m, tPortal('host.cpuLoadNote', {
        count: signals.cpu.count ?? '-',
        ratio: signalText(signals.cpu.loadRatio1m, value => value.toFixed(2)),
      }))),
      summaryCardData(tPortal('host.cpuIdle'), this._idleCpu(signals), this._missingNote(signals.cpu.load1m, tPortal('host.cpuIdleNote', {
        count: signals.cpu.count ?? '-',
      }))),
      summaryCardData(tPortal('host.cpuBudget'), this._budgetValue(capacity.free.cpu, value => tPortal('host.cores', { value: formatCores(value) })), tPortal('host.cpuBudgetNote', {
        budget: formatCores(capacity.budget.cpu),
        external: formatCores(capacity.externalCpu),
      })),
      summaryCardData(tPortal('host.memory'), signalText(signals.memory.availableMb, formatMb), this._missingNote(signals.memory.availableMb, tPortal('host.memoryNote', {
        total: signalText(signals.memory.totalMb, formatMb),
      }))),
      summaryCardData(tPortal('host.memoryBudget'), this._budgetValue(capacity.free.ramMb, formatMb), tPortal('host.memoryBudgetNote', {
        budget: formatMb(capacity.budget.ramMb),
      })),
      this._pressureCard(signals.memory.pressureLevel, snapshot.policy?.pressureHighLevel),
      summaryCardData(tPortal('host.swap'), signalText(signals.swap.usedRatio, value => `${Math.round(value * 100)}%`), this._missingNote(signals.swap.usedRatio, tPortal('host.swapNote', {
        used: signalText(signals.swap.usedMb, formatMb),
        total: signalText(signals.swap.totalMb, formatMb),
        rate: signalText(swapRate, value => value.toFixed(1)),
      }))),
      summaryCardData(tPortal('host.compressor'), signalText(signals.memory.compressorMb, formatMb), this._missingNote(signals.memory.compressorMb, '')),
      summaryCardData(tPortal('host.gpu'), signalText(signals.gpu.utilizationPct, value => `${Math.round(value)}%`), this._missingNote(signals.gpu.utilizationPct, tPortal('host.gpuNote', {
        free: Number.isFinite(capacity.free.gpu) ? capacity.free.gpu.toFixed(2) : '-',
      }))),
      summaryCardData(tPortal('host.disk'), signalText(signals.disk.freeMb, formatMb), this._missingNote(signals.disk.freeMb, tPortal('host.diskNote', {
        total: signalText(signals.disk.totalMb, formatMb),
      }))),
      summaryCardData(tPortal('host.agents'), String(agents?.slots ?? '-'), tPortal('host.agentsNote', {
        waiters: agents?.waiters ?? '-',
      })),
      this._sandboxCard(snapshot.sandbox),
    ];
  }

  // Measured idle CPU, approximate: CPUs minus the 1-minute load average.
  _idleCpu(signals) {
    if (!isKnown(signals.cpu.load1m) || !Number.isFinite(signals.cpu.count)) return '-';
    return `≈ ${tPortal('host.cores', { value: formatCores(Math.max(0, signals.cpu.count - signals.cpu.load1m.value)) })}`;
  }

  // What the admission budget has left; below zero it is a deficit, not a lack of idle hardware.
  _budgetValue(free, format) {
    if (!Number.isFinite(free)) return '-';
    return free < 0 ? tPortal('host.deficit', { amount: format(-free) }) : format(free);
  }

  // The OS sandbox backend's host probe: which checks passed, or why Sandbox runs are refused on this host.
  _sandboxCard(probe) {
    if (!probe) return summaryCardData(tPortal('host.sandbox'), '-', '');
    let note = probe.ok
      ? tPortal('host.sandboxNote', {
        backend: probe.backend,
        checks: probe.checks.map(check => check.name).join(', '),
        ms: probe.ms,
      })
      : tPortal('host.sandboxReason', {
        backend: probe.backend,
        reason: probe.reason,
      });
    return summaryCardData(tPortal('host.sandbox'), tPortal(probe.ok ? 'host.sandboxAvailable' : 'host.sandboxUnavailable'), note);
  }

  // What the sandbox backend recorded for one operation: backend, network and canary, or its refusal reason.
  _sandboxText(sandbox) {
    if (!sandbox) return '-';
    if (sandbox.reason) return tPortal('host.sandboxRefused', { reason: sandbox.reason });
    let checks = sandbox.canary?.checks ?? [];
    return tPortal('host.sandboxRun', {
      backend: sandbox.backend,
      network: sandbox.network === 'local' ? tPortal('host.network.local', { ports: joinOrDash(sandbox.ports ?? []) }) : tPortal('host.network.offline'),
      passed: checks.filter(check => check.ok).length,
      total: checks.length,
      ms: sandbox.canary?.ms ?? '-',
    });
  }

  _capacityNotes(capacity, modes) {
    let notes = [];
    if (modes?.sandbox && !modes.sandbox.available) notes.push(tPortal('host.sandboxNoBackend'));
    if (capacity.unknown?.length) notes.push(tPortal('host.unknownDimensions', { dimensions: capacity.unknown.join(', ') }));
    let held = Object.keys(capacity.exclusiveHeld ?? {});
    if (held.length) notes.push(tPortal('host.exclusiveHeld', { keys: held.join(', ') }));
    return notes.join(' ');
  }

  _title(lease) {
    return lease.label || lease.command || lease.profile || lease.leaseId;
  }

  _ownerFields(lease) {
    return [
      {
        label: tPortal('host.field.profile'),
        value: lease.profile ?? '-',
      },
      {
        label: tPortal('host.field.project'),
        value: lease.project ?? '-',
      },
      {
        label: tPortal('host.field.task'),
        value: lease.taskId ?? '-',
      },
    ];
  }

  // Required and effective isolation mode, why that mode is required, and the result of the check before
  // launch: admitted, or refused with a readable reason.
  _isolationFields(item) {
    let isolation = item.isolation;
    if (!isolation) {
      return [
        {
          label: tPortal('host.field.isolation'),
          value: tPortal('host.isolation.notRecorded'),
        },
      ];
    }
    let why = (isolation.why ?? []).map(reason => tPortal(`host.isolationWhy.${reason}`));
    return [
      {
        label: tPortal('host.field.isolationRequired'),
        value: why.length ? `${tPortal(`host.isolation.${isolation.required}`)} (${why.join(', ')})` : tPortal(`host.isolation.${isolation.required}`),
      },
      {
        label: tPortal('host.field.isolationEffective'),
        value: isolation.effective ? tPortal(`host.isolation.${isolation.effective}`) : tPortal('host.isolation.none'),
      },
      {
        label: tPortal('host.field.isolationCheck'),
        value: isolation.blocked ? tPortal('host.isolation.refused', { reason: tPortal(`host.block.${isolation.blocked}`) }) : tPortal('host.isolation.admitted'),
      },
      {
        label: tPortal('host.field.sandbox'),
        value: this._sandboxText(isolation.sandbox),
      },
    ];
  }

  // A readable exit reason; a reason without text of its own shows as recorded.
  _exitText(reason) {
    let key = `host.exit.${reason}`;
    let text = tPortal(key);
    return text && !text.endsWith(key) ? text : reason;
  }

  _lostFields(lost) {
    if (!lost) return [];
    return [
      {
        label: tPortal('host.field.holderLost'),
        value: tPortal('host.holderLostValue', {
          reason: lost.reason,
          time: formatTime(lost.at),
        }),
      },
    ];
  }

  _duplicateFields(item) {
    if (!item.duplicates) return [];
    return [
      {
        label: tPortal('host.field.duplicates'),
        value: String(item.duplicates),
      },
    ];
  }

  _peak(usage) {
    return usage ? `${formatMb(usage.peakRssMb)} / ≈ ${usage.peakCpuPct}%` : '-';
  }

  _queueCard(lease, now) {
    let wait = lease.wait ?? {};
    let holders = (wait.blockedBy ?? []).map(blocker => `${blocker.taskId || blocker.project || '-'} (${blocker.leaseId})`);
    let reason = wait.reason ? tPortal(`host.reason.${wait.reason}`) : tPortal('host.reason.pending');
    return detailCardData(this._title(lease), reason, [
      ...this._ownerFields(lease),
      {
        label: tPortal('host.field.waitingFor'),
        value: wait.dimension ?? '-',
      },
      {
        label: tPortal('host.field.heldBy'),
        value: holders.length ? holders.join(', ') : tPortal(wait.reason === 'host_memory' || wait.reason === 'host_gpu' ? 'host.heldByHost' : 'host.heldByNone'),
      },
      {
        label: tPortal('host.field.reason'),
        value: reason,
      },
      {
        label: tPortal('host.field.position'),
        value: String(wait.position ?? '-'),
      },
      {
        label: tPortal('host.field.waited'),
        value: formatMs(now - lease.requestedAt),
      },
      ...this._isolationFields(lease),
      ...this._duplicateFields(lease),
    ], {
      variant: 'waiting',
      note: wait.detail ?? '',
    });
  }

  _leaseCard(lease, now) {
    let processGroup = lease.process ? `${lease.process.rootPid} / ${lease.process.pgid}` : '-';
    let usage = lease.usage;
    return detailCardData(this._title(lease), tPortal(`host.state.${lease.state}`), [
      ...this._ownerFields(lease),
      {
        label: tPortal('host.field.holder'),
        value: lease.holder?.pid ? String(lease.holder.pid) : '-',
      },
      {
        label: tPortal('host.field.process'),
        value: processGroup,
      },
      {
        label: tPortal('host.field.descendants'),
        value: String(lease.process?.descendants ?? 0),
      },
      {
        label: tPortal('host.field.ports'),
        value: joinOrDash(lease.ports ?? []),
      },
      {
        label: tPortal('host.field.consumers'),
        value: String(lease.consumers?.length ?? 0),
      },
      {
        label: tPortal('host.field.held'),
        value: formatMs(now - (lease.grantedAt ?? now)),
      },
      {
        label: tPortal('host.field.peak'),
        value: this._peak(usage),
      },
      ...this._isolationFields(lease),
      ...this._lostFields(lease.holderLost),
      ...this._duplicateFields(lease),
    ], {
      variant: STATE_VARIANTS[lease.state] ?? '',
    });
  }

  _historyCard(entry, now) {
    let usage = entry.usage;
    let exit = entry.signal ? `${entry.exitReason} (${entry.signal})` : `${entry.exitReason} (${entry.exitCode ?? '-'})`;
    return detailCardData(this._title(entry), this._exitText(entry.exitReason), [
      ...this._ownerFields(entry),
      {
        label: tPortal('host.field.queue'),
        value: formatMs(entry.queueMs),
      },
      {
        label: tPortal('host.field.run'),
        value: formatMs(entry.execMs),
      },
      {
        label: tPortal('host.field.cleanup'),
        value: formatMs(entry.cleanupMs),
      },
      {
        label: tPortal('host.field.exit'),
        value: exit,
      },
      {
        label: tPortal('host.field.peak'),
        value: this._peak(usage),
      },
      {
        label: tPortal('host.field.gaps'),
        value: usage ? String(usage.samplingGaps) : '-',
      },
      {
        label: tPortal('host.field.ended'),
        value: tPortal('host.endedValue', {
          time: formatTime(entry.endedAt),
          ago: tPortal('host.ago', { duration: formatMs(now - entry.endedAt) }),
        }),
      },
      ...this._isolationFields(entry),
      ...this._lostFields(entry.lost),
      ...this._duplicateFields(entry),
    ], {
      variant: EXIT_VARIANTS[entry.exitReason] ?? 'error',
      note: entry.isolation?.blocked ? entry.isolation.detail ?? '' : '',
    });
  }
}

HostResourcesView.template = html`
<section class="rtc-host">
  <sn-section-header heading="${tPortal('host.title')}" process-inner-html="false">
    <span slot="actions" class="rtc-updated" ${{ textContent: 'sampledText' }}></span>
  </sn-section-header>
  <div class="rtc-summary" ${{ itemize: 'summaryCards', 'item-tag': 'rc-summary-card' }}></div>
  <div class="rtc-summary-note" ${{ textContent: 'notesText', '@hidden': 'hideNotes' }}></div>
  <sn-section-header heading="${tPortal('monitor.trends')}"></sn-section-header>
  <rc-host-trends class="rtc-trends" ref="hostTrends"></rc-host-trends>
  <sn-section-header heading="${tPortal('monitor.processes')}"></sn-section-header>
  <rc-process-tree class="rtc-processes" ref="processes"></rc-process-tree>
  <sn-section-header heading="${tPortal('host.queue')}"></sn-section-header>
  <sn-empty-state class="rtc-host-empty" ${{ textContent: 'queueEmptyText', '@hidden': 'hideQueueEmpty' }}></sn-empty-state>
  <div class="rtc-instance-list" ${{ itemize: 'queueItems', 'item-tag': 'rc-detail-card' }}></div>
  <sn-section-header heading="${tPortal('host.leases')}"></sn-section-header>
  <sn-empty-state class="rtc-host-empty" ${{ textContent: 'leasesEmptyText', '@hidden': 'hideLeasesEmpty' }}></sn-empty-state>
  <div class="rtc-instance-list" ${{ itemize: 'leaseItems', 'item-tag': 'rc-detail-card' }}></div>
  <sn-section-header heading="${tPortal('host.history')}"></sn-section-header>
  <sn-empty-state class="rtc-host-empty" ${{ textContent: 'historyEmptyText', '@hidden': 'hideHistoryEmpty' }}></sn-empty-state>
  <div class="rtc-instance-list" ${{ itemize: 'historyItems', 'item-tag': 'rc-detail-card' }}></div>
</section>
`;

HostResourcesView.reg('rc-host-resources');
