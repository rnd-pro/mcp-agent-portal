import { getJson, postJson } from '../common/http.js';
import { tPortal } from '../common/localization.js';
import { stateSync } from '../state-sync.js';
import { portalCycle } from '../services/portal-client.js';
import { refreshHost, subscribeHost, readSubscription } from '../services/monitoring-sources.js';
import { quotaRows } from '../panels/MonitoringDashboard/subscription-rows.js';

function loadText(value) {
  return Number.isFinite(value) ? Math.round(value) + '%' : '—';
}

/**
 * @param {HTMLDetailsElement} panel
 * @returns {() => void}
 */
export function bindHostControls(panel) {
  let select = panel.querySelector('select');
  let slider = panel.querySelector('input');
  let output = panel.querySelector('output');
  let usage = panel.querySelector('[data-usage]');
  let quota = /** @type {HTMLElement} */ (panel.querySelector('[data-quota]'));
  let groupStatus = panel.querySelector('[data-group-status]');
  let budgetStatus = panel.querySelector('[data-budget-status]');
  let stop;
  let sample;
  let subscription;
  let preview = false;
  let saving = false;
  let loadId = 0;
  let active;
  for (let element of /** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll('[data-label]'))) {
    element.textContent = tPortal('hostControl.' + element.dataset.label);
  }

  panel.querySelector('summary').setAttribute('aria-label', tPortal('hostControl.controls'));

  async function readGroups() {
    let id = ++loadId;
    try {
      let catalog = await getJson('/api/settings/groups');
      if (id !== loadId) return;
      active = catalog.active;
      let placeholder = new Option(tPortal('hostControl.choose'), '');
      placeholder.disabled = true;
      select.replaceChildren(placeholder, ...catalog.groups.map(group => {
        let item = new Option(group.name, group.name);
        item.disabled = !group.ready;
        return item;
      }));
      select.value = active ?? '';
      select.disabled = !catalog.groups.some(group => group.ready);
      groupStatus.textContent = '';
    } catch (error) {
      groupStatus.textContent = error.message;
    }
  }

  select.onchange = async () => {
    select.disabled = true;
    try {
      let result = await postJson('/api/settings/groups', { action: 'activate', name: select.value });
      active = result.active;
      groupStatus.textContent = tPortal('groupBoard.activeSet', { name: active });
    } catch (error) {
      groupStatus.textContent = error.message;
    } finally {
      select.value = active ?? '';
      select.disabled = false;
    }
  };

  function render(state) {
    sample = state;
    if (portalCycle) {
      subscription = state.quota;
      quota.title = state.errors.quota || '';
      showQuota();
    } else if (subscription) showQuota();
    let limit = state?.data?.budget;
    let point = state?.history.at(-1);
    if (!limit) {
      slider.disabled = true;
      output.value = '—';
      usage.textContent = state?.error ?? '…';
      return;
    }
    if (!preview && !saving) {
      slider.value = String(limit.percent);
      output.value = limit.percent + '%';
      slider.disabled = false;
    }
    usage.textContent = [
      tPortal('hostControl.' + limit.mode),
      tPortal('hostControl.running', { count: limit.running, max: limit.limit }),
      limit.draining ? tPortal('hostControl.drain') : '',
      'CPU ' + loadText(point?.cpu),
      'RAM ' + loadText(point?.ram),
      'GPU ' + loadText(point?.gpu),
      state.error,
    ].filter(Boolean).join(' · ');
  }

  slider.oninput = () => {
    preview = true;
    output.value = slider.value + '%';
  };
  slider.onchange = async () => {
    preview = false;
    saving = true;
    slider.disabled = true;
    budgetStatus.textContent = '';
    try {
      await postJson('/api/settings/host-budget', { percent: Number(slider.value) });
      sample = await refreshHost();
    } catch (error) {
      budgetStatus.textContent = error.message;
    } finally {
      saving = false;
      render(sample);
    }
  };

  function showQuota() {
    quota.textContent = quotaRows(subscription).map(row => row.label + ' · ' + row.value).join(' / ');
  }

  async function readQuota() {
    subscription = null;
    quota.title = '';
    quota.textContent = tPortal('workflow.load.quotaUnknown');
    try {
      subscription = await readSubscription();
      if (subscription) showQuota();
    } catch (error) {
      quota.title = error.message;
    }
  }

  function refresh() {
    if (!panel.open) return;
    readGroups();
    if (!portalCycle) readQuota();
  }
  panel.ontoggle = () => {
    stop?.();
    if (panel.open) {
      stop = subscribeHost(render);
      refresh();
    } else {
      preview = false;
    }
  };
  panel.onkeydown = event => {
    if (event.key === 'Escape') {
      panel.open = false;
      panel.querySelector('summary').focus();
    }
  };
  panel.querySelector('a').onclick = () => { panel.open = false; };
  let close = event => {
    if (panel.open && !panel.contains(event.target)) panel.open = false;
  };
  document.addEventListener('pointerdown', close);
  let offStatus = stateSync.onStatus(status => { if (status === 'open') refresh(); });
  let offSettings = stateSync.on('settings', settings => {
    if (panel.open && settings?.agentPortal?.activeResourceGroup !== active) readGroups();
  });
  return () => {
    stop?.();
    offStatus();
    offSettings();
    document.removeEventListener('pointerdown', close);
  };
}
