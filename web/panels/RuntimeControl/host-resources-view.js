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

/**
 * Renders the read-only host resources section of Runtime Control.
 */
export class HostResourcesView {
  /**
   * @param {{summary: HTMLElement, notes: HTMLElement, sampled: HTMLElement, queue: HTMLElement, leases: HTMLElement, history: HTMLElement}} refs
   * @param {(key: string, params?: Record<string, unknown>) => string} t
   * @param {{summaryCard: Function, detailCard: Function, formatDuration: (seconds: number) => string}} cards
   *   the Runtime Control card builders, so both sections share one card shell
   */
  constructor(refs, t, cards) {
    this.refs = refs;
    this.t = t;
    this.cards = cards;
  }

  _formatMs(ms) {
    if (!Number.isFinite(ms)) return '-';
    if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return this.cards.formatDuration(ms / 1000);
  }

  /**
   * @param {any} snapshot `GET /api/runtime/host` body, or null when the request failed
   * @param {string} [error]
   */
  render(snapshot, error = '') {
    if (!snapshot?.ok) {
      let message = this.t('host.unavailable', { error: snapshot?.error || error || '-' });
      this.refs.summary.replaceChildren();
      this.refs.notes.textContent = message;
      this.refs.sampled.textContent = '';
      for (let list of [this.refs.queue, this.refs.leases, this.refs.history]) list.replaceChildren();
      return;
    }
    let now = Date.now();
    this.refs.sampled.textContent = this.t(snapshot.signals?.platform === 'injected' ? 'host.sampledInjected' : 'host.sampled', {
      time: new Date(snapshot.sampledAt).toLocaleTimeString(),
      mode: snapshot.policy?.agentAdmission ?? '-',
    });
    this.refs.summary.replaceChildren(...this._summaryCards(snapshot));
    this.refs.notes.textContent = this._capacityNotes(snapshot.capacity, snapshot.modes);
    this._renderList(this.refs.queue, snapshot.waiting, lease => this._queueCard(lease, now), 'host.queueEmpty');
    this._renderList(this.refs.leases, snapshot.leases, lease => this._leaseCard(lease, now), 'host.leasesEmpty');
    this._renderList(this.refs.history, snapshot.history, entry => this._historyCard(entry, now), 'host.historyEmpty');
  }

  _missingNote(signal, note) {
    if (isKnown(signal)) return note;
    return this.t('host.missing', { reason: signal?.missing ?? '-' });
  }

  _pressureCard(signal, threshold) {
    let level = signal?.unit === 'level';
    let value = signalText(signal, reading => level ? String(reading) : [reading, signal.unit].join(' ').trim());
    let note = level ? this.t('host.pressureNote', { threshold: threshold ?? '-' }) : this.t('host.pressureTime');
    return this.cards.summaryCard(this.t('host.pressure'), value, this._missingNote(signal, note));
  }

  _summaryCards(snapshot) {
    let { capacity, agents } = snapshot;
    let signals = { ...snapshot.signals };
    for (let name of ['cpu', 'memory', 'swap', 'gpu', 'disk']) signals[name] ??= {};
    let t = this.t;
    let swapRate = signals.swap.swapOutsPerSec;
    return [
      this.cards.summaryCard(t('host.cpuLoad'), signalText(signals.cpu.load1m, value => value.toFixed(2)), this._missingNote(signals.cpu.load1m, t('host.cpuLoadNote', {
        count: signals.cpu.count ?? '-',
        ratio: signalText(signals.cpu.loadRatio1m, value => value.toFixed(2)),
      }))),
      this.cards.summaryCard(t('host.cpuIdle'), this._idleCpu(signals), this._missingNote(signals.cpu.load1m, t('host.cpuIdleNote', {
        count: signals.cpu.count ?? '-',
      }))),
      this.cards.summaryCard(t('host.cpuBudget'), this._budgetValue(capacity.free.cpu, value => t('host.cores', { value: formatCores(value) })), t('host.cpuBudgetNote', {
        budget: formatCores(capacity.budget.cpu),
        external: formatCores(capacity.externalCpu),
      })),
      this.cards.summaryCard(t('host.memory'), signalText(signals.memory.availableMb, formatMb), this._missingNote(signals.memory.availableMb, t('host.memoryNote', {
        total: signalText(signals.memory.totalMb, formatMb),
      }))),
      this.cards.summaryCard(t('host.memoryBudget'), this._budgetValue(capacity.free.ramMb, formatMb), t('host.memoryBudgetNote', {
        budget: formatMb(capacity.budget.ramMb),
      })),
      this._pressureCard(signals.memory.pressureLevel, snapshot.policy?.pressureHighLevel),
      this.cards.summaryCard(t('host.swap'), signalText(signals.swap.usedRatio, value => `${Math.round(value * 100)}%`), this._missingNote(signals.swap.usedRatio, t('host.swapNote', {
        used: signalText(signals.swap.usedMb, formatMb),
        total: signalText(signals.swap.totalMb, formatMb),
        rate: signalText(swapRate, value => value.toFixed(1)),
      }))),
      this.cards.summaryCard(t('host.compressor'), signalText(signals.memory.compressorMb, formatMb), this._missingNote(signals.memory.compressorMb, '')),
      this.cards.summaryCard(t('host.gpu'), signalText(signals.gpu.utilizationPct, value => `${Math.round(value)}%`), this._missingNote(signals.gpu.utilizationPct, t('host.gpuNote', {
        free: Number.isFinite(capacity.free.gpu) ? capacity.free.gpu.toFixed(2) : '-',
      }))),
      this.cards.summaryCard(t('host.disk'), signalText(signals.disk.freeMb, formatMb), this._missingNote(signals.disk.freeMb, t('host.diskNote', {
        total: signalText(signals.disk.totalMb, formatMb),
      }))),
      this.cards.summaryCard(t('host.agents'), String(agents?.slots ?? '-'), t('host.agentsNote', {
        waiters: agents?.waiters ?? '-',
      })),
      this._sandboxCard(snapshot.sandbox),
    ];
  }

  // Measured idle CPU, approximate: CPUs minus the 1-minute load average.
  _idleCpu(signals) {
    if (!isKnown(signals.cpu.load1m) || !Number.isFinite(signals.cpu.count)) return '-';
    return `≈ ${this.t('host.cores', { value: formatCores(Math.max(0, signals.cpu.count - signals.cpu.load1m.value)) })}`;
  }

  // What the admission budget has left; below zero it is a deficit, not a lack of idle hardware.
  _budgetValue(free, format) {
    if (!Number.isFinite(free)) return '-';
    return free < 0 ? this.t('host.deficit', { amount: format(-free) }) : format(free);
  }

  // The OS sandbox backend's host probe: which checks passed, or why Sandbox runs are refused on this host.
  _sandboxCard(probe) {
    let t = this.t;
    if (!probe) return this.cards.summaryCard(t('host.sandbox'), '-', '');
    let note = probe.ok
      ? t('host.sandboxNote', {
        backend: probe.backend,
        checks: probe.checks.map(check => check.name).join(', '),
        ms: probe.ms,
      })
      : t('host.sandboxReason', {
        backend: probe.backend,
        reason: probe.reason,
      });
    return this.cards.summaryCard(t('host.sandbox'), t(probe.ok ? 'host.sandboxAvailable' : 'host.sandboxUnavailable'), note);
  }

  // What the sandbox backend recorded for one operation: backend, network and canary, or its refusal reason.
  _sandboxText(sandbox) {
    let t = this.t;
    if (!sandbox) return '-';
    if (sandbox.reason) return t('host.sandboxRefused', { reason: sandbox.reason });
    let checks = sandbox.canary?.checks ?? [];
    return t('host.sandboxRun', {
      backend: sandbox.backend,
      network: sandbox.network === 'local' ? t('host.network.local', { ports: joinOrDash(sandbox.ports ?? []) }) : t('host.network.offline'),
      passed: checks.filter(check => check.ok).length,
      total: checks.length,
      ms: sandbox.canary?.ms ?? '-',
    });
  }

  _capacityNotes(capacity, modes) {
    let notes = [];
    if (modes?.sandbox && !modes.sandbox.available) notes.push(this.t('host.sandboxNoBackend'));
    if (capacity.unknown?.length) notes.push(this.t('host.unknownDimensions', { dimensions: capacity.unknown.join(', ') }));
    let held = Object.keys(capacity.exclusiveHeld ?? {});
    if (held.length) notes.push(this.t('host.exclusiveHeld', { keys: held.join(', ') }));
    return notes.join(' ');
  }

  _renderList(container, items, toCard, emptyKey) {
    if (!items?.length) {
      let empty = document.createElement('sn-empty-state');
      empty.className = 'rtc-host-empty';
      empty.textContent = this.t(emptyKey);
      container.replaceChildren(empty);
      return;
    }
    container.replaceChildren(...items.map(toCard));
  }

  _title(lease) {
    return lease.label || lease.command || lease.profile || lease.leaseId;
  }

  _ownerFields(lease) {
    let t = this.t;
    return [
      {
        label: t('host.field.profile'),
        value: lease.profile ?? '-',
      },
      {
        label: t('host.field.project'),
        value: lease.project ?? '-',
      },
      {
        label: t('host.field.task'),
        value: lease.taskId ?? '-',
      },
    ];
  }

  // Required and effective isolation mode, why that mode is required, and the result of the check before
  // launch: admitted, or refused with a readable reason.
  _isolationFields(item) {
    let t = this.t;
    let isolation = item.isolation;
    if (!isolation) {
      return [
        {
          label: t('host.field.isolation'),
          value: t('host.isolation.notRecorded'),
        },
      ];
    }
    let why = (isolation.why ?? []).map(reason => t(`host.isolationWhy.${reason}`));
    return [
      {
        label: t('host.field.isolationRequired'),
        value: why.length ? `${t(`host.isolation.${isolation.required}`)} (${why.join(', ')})` : t(`host.isolation.${isolation.required}`),
      },
      {
        label: t('host.field.isolationEffective'),
        value: isolation.effective ? t(`host.isolation.${isolation.effective}`) : t('host.isolation.none'),
      },
      {
        label: t('host.field.isolationCheck'),
        value: isolation.blocked ? t('host.isolation.refused', { reason: t(`host.block.${isolation.blocked}`) }) : t('host.isolation.admitted'),
      },
      {
        label: t('host.field.sandbox'),
        value: this._sandboxText(isolation.sandbox),
      },
    ];
  }

  // A readable exit reason; a reason without text of its own shows as recorded.
  _exitText(reason) {
    let key = `host.exit.${reason}`;
    let text = this.t(key);
    return text && !text.endsWith(key) ? text : reason;
  }

  _lostFields(lost) {
    if (!lost) return [];
    return [
      {
        label: this.t('host.field.holderLost'),
        value: this.t('host.holderLostValue', {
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
        label: this.t('host.field.duplicates'),
        value: String(item.duplicates),
      },
    ];
  }

  _peak(usage) {
    return usage ? `${formatMb(usage.peakRssMb)} / ≈ ${usage.peakCpuPct}%` : '-';
  }

  _queueCard(lease, now) {
    let t = this.t;
    let wait = lease.wait ?? {};
    let holders = (wait.blockedBy ?? []).map(blocker => `${blocker.taskId || blocker.project || '-'} (${blocker.leaseId})`);
    let reason = wait.reason ? t(`host.reason.${wait.reason}`) : t('host.reason.pending');
    return this.cards.detailCard(this._title(lease), reason, [
      ...this._ownerFields(lease),
      {
        label: t('host.field.waitingFor'),
        value: wait.dimension ?? '-',
      },
      {
        label: t('host.field.heldBy'),
        value: holders.length ? holders.join(', ') : t(wait.reason === 'host_memory' || wait.reason === 'host_gpu' ? 'host.heldByHost' : 'host.heldByNone'),
      },
      {
        label: t('host.field.reason'),
        value: reason,
      },
      {
        label: t('host.field.position'),
        value: String(wait.position ?? '-'),
      },
      {
        label: t('host.field.waited'),
        value: this._formatMs(now - lease.requestedAt),
      },
      ...this._isolationFields(lease),
      ...this._duplicateFields(lease),
    ], {
      variant: 'waiting',
      note: wait.detail ?? '',
    });
  }

  _leaseCard(lease, now) {
    let t = this.t;
    let processGroup = lease.process ? `${lease.process.rootPid} / ${lease.process.pgid}` : '-';
    let usage = lease.usage;
    return this.cards.detailCard(this._title(lease), t(`host.state.${lease.state}`), [
      ...this._ownerFields(lease),
      {
        label: t('host.field.holder'),
        value: lease.holder?.pid ? String(lease.holder.pid) : '-',
      },
      {
        label: t('host.field.process'),
        value: processGroup,
      },
      {
        label: t('host.field.descendants'),
        value: String(lease.process?.descendants ?? 0),
      },
      {
        label: t('host.field.ports'),
        value: joinOrDash(lease.ports ?? []),
      },
      {
        label: t('host.field.consumers'),
        value: String(lease.consumers?.length ?? 0),
      },
      {
        label: t('host.field.held'),
        value: this._formatMs(now - (lease.grantedAt ?? now)),
      },
      {
        label: t('host.field.peak'),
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
    let t = this.t;
    let usage = entry.usage;
    let exit = entry.signal ? `${entry.exitReason} (${entry.signal})` : `${entry.exitReason} (${entry.exitCode ?? '-'})`;
    return this.cards.detailCard(this._title(entry), this._exitText(entry.exitReason), [
      ...this._ownerFields(entry),
      {
        label: t('host.field.queue'),
        value: this._formatMs(entry.queueMs),
      },
      {
        label: t('host.field.run'),
        value: this._formatMs(entry.execMs),
      },
      {
        label: t('host.field.cleanup'),
        value: this._formatMs(entry.cleanupMs),
      },
      {
        label: t('host.field.exit'),
        value: exit,
      },
      {
        label: t('host.field.peak'),
        value: this._peak(usage),
      },
      {
        label: t('host.field.gaps'),
        value: usage ? String(usage.samplingGaps) : '-',
      },
      {
        label: t('host.field.ended'),
        value: t('host.endedValue', {
          time: formatTime(entry.endedAt),
          ago: t('host.ago', { duration: this._formatMs(now - entry.endedAt) }),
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
