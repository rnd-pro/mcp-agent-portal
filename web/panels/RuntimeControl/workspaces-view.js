const KEPT_VARIANT = 'waiting';

/**
 * @param {number|null} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

async function post(path, body) {
  let res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, body: await res.json().catch(() => ({})) };
}

/**
 * Renders the Workspaces section of Runtime Control: usage, then one card per registered workspace with
 * its protection verdict and the pin, quarantine and restore actions. The server decides; the view only
 * shows the verdict and sends the action.
 */
export class WorkspacesView {
  /**
   * @param {{summary: HTMLElement, list: HTMLElement, dryRun: HTMLElement, dryRunResult: HTMLElement}} refs
   * @param {(key: string, params?: Record<string, unknown>) => string} t
   * @param {{summaryCard: Function, detailCard: Function}} cards
   * @param {() => void} onChanged
   */
  constructor(refs, t, cards, onChanged) {
    this.refs = refs;
    this.t = t;
    this.cards = cards;
    this.onChanged = onChanged;
    this.refs.dryRun.onclick = () => this._dryRun();
  }

  render(inventory, error) {
    let { summary, list } = this.refs;
    if (!inventory) {
      summary.replaceChildren();
      list.replaceChildren(this._note(this.t('workspaces.unavailable', { error })));
      return;
    }
    let { usage, items } = inventory;
    summary.replaceChildren(
      this.cards.summaryCard(this.t('workspaces.used'), formatBytes(usage.usedBytes), this.t('workspaces.count', { count: items.length })),
      this.cards.summaryCard(this.t('workspaces.reclaimable'), formatBytes(usage.reclaimableBytes)),
      this.cards.summaryCard(
        this.t('workspaces.limit'),
        usage.diskLimitBytes ? formatBytes(usage.diskLimitBytes) : this.t('workspaces.noLimit'),
        usage.overLimit ? this.t('workspaces.overLimit') : '',
        { variant: usage.overLimit ? 'warning' : '' },
      ),
    );
    list.replaceChildren(...(items.length
      ? items.map(item => this._card(item))
      : [this._note(this.t('workspaces.empty'))]));
  }

  _note(text) {
    let note = document.createElement('div');
    note.className = 'rtc-summary-note';
    note.textContent = text;
    return note;
  }

  _statusOf(item) {
    if (item.quarantine) return this.t('workspaces.quarantinedUntil', { time: new Date(item.quarantine.retainUntil).toLocaleDateString() });
    if (item.decision === 'quarantine') return this.t('workspaces.eligible');
    return this.t('workspaces.keptBecause', { reason: this.t(`workspaces.reason.${item.reason}`) });
  }

  _changesOf(item) {
    if (item.dirtyEntries === null) return this.t('workspaces.changesUnknown');
    return this.t('workspaces.changesValue', {
      dirty: item.dirtyEntries,
      untracked: item.untrackedEntries,
      commits: item.uniqueCommits ?? '-',
    });
  }

  _card(item) {
    let fields = [
      { label: this.t('workspaces.owner'), value: item.owner || '-' },
      { label: this.t('workspaces.task'), value: item.taskId || '-' },
      { label: this.t('workspaces.status'), value: item.status || '-' },
      { label: this.t('workspaces.size'), value: formatBytes(item.bytes) },
      { label: this.t('workspaces.changes'), value: this._changesOf(item) },
      { label: this.t('workspaces.dependents'), value: String(item.dependents) },
    ];
    if (item.uncertainty.length) {
      fields.push({
        label: this.t('workspaces.uncertainty'),
        value: item.uncertainty.map(code => this.t(`workspaces.uncertainty.${code}`)).join(', '),
      });
    }
    let card = this.cards.detailCard(item.id, this._statusOf(item), fields, {
      variant: item.decision === 'keep' ? KEPT_VARIANT : '',
      note: item.path,
    });
    card.append(this._actions(item));
    return card;
  }

  _actions(item) {
    let actions = document.createElement('div');
    actions.className = 'rtc-actions';
    let add = (label, run, disabled = false) => {
      let button = document.createElement('sn-button');
      button.textContent = label;
      if (disabled) button.setAttribute('disabled', '');
      button.onclick = () => run();
      actions.append(button);
    };
    let pinLabel = this.t(item.pinned ? 'workspaces.unpin' : 'workspaces.pin');
    let pinned = !item.pinned;
    add(pinLabel, () => this._act('/api/workspaces/pin', { id: item.id, pinned }), Boolean(item.quarantine));
    if (item.quarantine) {
      add(this.t('workspaces.restore'), () => this._act('/api/workspaces/restore', { id: item.id }));
    } else {
      let quarantineDisabled = item.decision !== 'quarantine';
      add(this.t('workspaces.quarantine'), () => this._act('/api/workspaces/quarantine', { id: item.id }), quarantineDisabled);
    }
    return actions;
  }

  async _act(path, body) {
    let result = await post(path, body);
    this.refs.dryRunResult.textContent = result.ok ? '' : this.t('workspaces.actionFailed', { error: result.body.error ?? '' });
    this.onChanged();
  }

  async _dryRun() {
    let res = await fetch('/api/workspaces/dry-run');
    let plan = await res.json();
    this.refs.dryRunResult.textContent = res.ok
      ? this.t('workspaces.dryRunResult', {
        quarantine: plan.wouldQuarantine.length,
        keep: plan.wouldKeep.length,
        purge: plan.wouldPurge.length,
      })
      : this.t('workspaces.actionFailed', { error: plan.error ?? '' });
  }
}
