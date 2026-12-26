import { Symbiote } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { mergeCatalog } from '../../common/theme-catalog.js';
import { canApply } from '../../common/theme-gallery-apply.js';
import {
  approveInterfaceEntry,
  returnFromInterface,
  revokeInterfaceEntry,
  switchToInterfaceEntry,
} from '../../common/interface-theme-gallery-actions.js';
import { fetchInterfaceStatus, withInterfaceEntries } from '../../common/interface-theme-gallery.js';
import { activeInterfaceThemeId, guardedLeave, INTERFACE_STATE_EVENT } from '../../common/interface-theme-start.js';
import { noticeText as interfaceNoticeText, showInterfaceNotice } from '../../common/interface-theme-notice.js';
import { GALLERY_REQUEST_EVENT, takeGalleryRequest } from '../../common/theme-gallery-request.js';
import { cardContext } from './ThemeGalleryFamily.js';
import { escapeTarget, focusByKey } from './ThemeGalleryFocus.js';
import { emptyFilters, matchesFilters } from './ThemeGalleryFilters.js';
import {
  familyKey,
  label,
  OTHER_FAMILY,
  refusalText,
  taskLabel,
} from './ThemeGalleryFacts.js';
import { ThemeGalleryLookBar } from './ThemeGalleryLookBar.js';
import { ThemeGalleryPicks } from './ThemeGalleryPicks.js';
import {
  lookName,
  modeFor,
  noticeText,
  renderDetail,
  renderMain,
  renderSide,
  renderTray,
} from './ThemeGalleryPanelRender.js';
import tpl from './ThemeGalleryPanel.tpl.js';
import css from './ThemeGalleryPanel.css.js';

const COMPARE_MIN = 2;

/** @typedef {{ message?: string, kind?: string, reason?: string, held?: boolean }} InterfaceOutcome */

/**
 * A return during a start is a normal outcome. When the save failed, the Portal notice already says so, so the gallery
 * shows no second text.
 * @param {{ saved?: boolean }} result
 * @returns {{ message: string, kind: 'success' | 'info' }}
 */
function returnedOutcome(result) {
  if (result.saved === false) return { message: '', kind: 'info' };
  return { message: label('interface.returned'), kind: 'success' };
}

/**
 * A rejected interface action is shown as an error; it never reaches the page as an unhandled rejection.
 * @param {() => Promise<InterfaceOutcome>} action
 * @returns {Promise<InterfaceOutcome>}
 */
async function settleOutcome(action) {
  try {
    return await action();
  } catch {
    return { message: interfaceNoticeText('action-failed'), kind: 'error' };
  }
}

export class ThemeGalleryPanel extends Symbiote {
  #catalog = null;
  #host = null;
  #interfaceBusy = false;
  #activeInterfaceId = null;
  #interfaceStatusFailed = false;
  #families = new Map();
  #selectedId = null;
  #detailMode = null;
  #familyId = null;
  #comparing = false;
  #picks = new ThemeGalleryPicks();
  #query = '';
  #filters = emptyFilters();
  #widget = null;
  #looks = null;

  renderCallback() {
    this.setAttribute('aria-label', tPortal('themeGallery.title'));
    this.ref.side.setAttribute('aria-label', tPortal('themeGallery.filtersLabel'));
    this.ref.search.setAttribute('aria-label', tPortal('themeGallery.searchLabel'));
    this.ref.search.placeholder = label('searchPlaceholder');
    this.ref.loading.textContent = tPortal('themeGallery.loading');
    this.#widget = document.querySelector('cascade-theme-widget');
    this.#looks = new ThemeGalleryLookBar({ applied: this.ref.applied, fault: this.ref.fault }, {
      names: (variant, mode) => lookName(this.#catalog?.entries ?? [], this.#modeLabels(), variant, mode),
      entries: () => this.#catalog?.entries ?? [],
      current: () => ({ variant: this.#currentVariant(), mode: this.#currentMode() }),
      callbacks: {
        onGoBack: () => this.#goBack(),
        onKeep: () => this.#keep(),
        onRetry: () => this.#afterLook(this.#looks.retry()),
        onClose: () => this.#closeFault(),
      },
    });
    this.#looks.setWidget(this.#widget);
    this.#widget?.addEventListener('cascade-theme-change', this.#onThemeChange);
    this.addEventListener('keydown', this.#onKey);
    document.addEventListener(GALLERY_REQUEST_EVENT, this.#onRequest);
    document.addEventListener(INTERFACE_STATE_EVENT, this.#onInterfaceState);
    this.#load();
  }

  destroyCallback() {
    this.#widget?.removeEventListener('cascade-theme-change', this.#onThemeChange);
    this.removeEventListener('keydown', this.#onKey);
    document.removeEventListener(GALLERY_REQUEST_EVENT, this.#onRequest);
    document.removeEventListener(INTERFACE_STATE_EVENT, this.#onInterfaceState);
  }

  #onRequest = () => {
    if (this.#catalog) this.#applyRequest();
  };

  /** The page mounted or removed an interface theme, by any route (gallery, way back, shortcut). */
  #onInterfaceState = () => {
    if (!this.#catalog) return;
    if (!this.#interfaceBusy) this.#setStatus('');
    this.#refreshInterfaces();
  };

  /** Shows the entry a menu thumbnail or the browse control asked for; an unknown id or no id shows the overview. */
  #applyRequest() {
    let id = takeGalleryRequest();
    if (id === undefined) return;
    let entry = id === null ? null : this.#catalog.entries.find((item) => item.id === id);
    this.#comparing = false;
    this.#detailMode = null;
    this.#setStatus('');
    if (entry) {
      this.#selectedId = entry.id;
    } else {
      this.#selectedId = null;
      this.#leaveViews();
      this.#clearQuery();
    }
    this.#render();
    if (!entry || !focusByKey(this, `card:${entry.id}`)) this.ref.search.focus();
  }

  #onThemeChange = () => {
    if (this.#catalog) this.#keepFocus(() => {});
  };

  #onKey = (event) => {
    if (event.key !== 'Escape') return;
    let target = escapeTarget({
      comparing: this.#comparing,
      selectedId: this.#selectedId,
      familyId: this.#familyId,
      filtered: this.#isFiltered(),
    });
    let close = {
      compare: () => this.#closeCompare(),
      detail: () => this.#closeDetail(),
      family: () => this.#closeFamily(),
      filters: () => this.#clearAll(),
    }[target];
    if (!close) return;
    event.preventDefault();
    close();
  };

  /**
   * Re-renders around a change and returns focus to the same control afterwards; when that control is gone, to the search field.
   * @param {() => void} change
   */
  #keepFocus(change) {
    let active = /** @type {HTMLElement | null} */ (this.ownerDocument.activeElement);
    let key = active && this.contains(active) ? active.dataset.focusKey ?? null : null;
    this.#setStatus('');
    change();
    this.#render();
    if (key && !focusByKey(this, key)) this.ref.search.focus();
  }

  async #load() {
    try {
      let response = await fetch('/api/theme-gallery');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.#host = await response.json();
    } catch {
      this.#host = { notice: 'request-failed' };
    }
    await this.#buildCatalog();
    this.#showNotice(this.#catalog);
    this.#render();
    this.ref.loading.hidden = true;
    this.#applyRequest();
  }

  /**
   * Reads the Portal's status of installed packs and rebuilds the catalog from the folder records and that status.
   * A failed status request leaves every other entry usable and says so.
   * @returns {Promise<void>}
   */
  async #buildCatalog() {
    let interfaces = await fetchInterfaceStatus();
    this.#activeInterfaceId = activeInterfaceThemeId();
    this.#catalog = withInterfaceEntries(mergeCatalog(this.#host ?? {}), interfaces.ok ? interfaces.themes : []);
    this.#families = new Map(this.#catalog.families.map((family) => [family.id, family]));
    this.#interfaceStatusFailed = !interfaces.ok;
  }

  /**
   * Re-reads the Portal after an interface action, so the gallery shows the state the Portal reports.
   * @returns {Promise<void>}
   */
  async #refreshInterfaces() {
    await this.#buildCatalog();
    this.#render();
  }

  /**
   * The notice area keeps a failed status read visible for as long as the last read failed; no action clears it.
   * @param {{ notice: string|null, skipped: any[] }} catalog
   */
  #showNotice(catalog) {
    let parts = [noticeText(catalog, tPortal), this.#interfaceStatusFailed ? label('interface.statusFailed') : null];
    let text = parts.filter(Boolean).join(' ') || null;
    this.ref.notice.hidden = text === null;
    if (text !== null) this.ref.notice.textContent = text;
  }

  #setStatus(text, tone = 'info') {
    this.ref.status.textContent = text;
    this.ref.status.dataset.tone = tone;
  }

  #isFiltered() {
    return this.#query !== '' || Object.values(this.#filters).some((value) => value !== 'all');
  }

  /** Leaves the family view and the comparison; used when the user searches or filters. */
  #leaveViews() {
    this.#familyId = null;
    this.#comparing = false;
  }

  #clearQuery() {
    this.#query = '';
    this.#filters = emptyFilters();
    this.ref.search.value = '';
  }

  #clearAll() {
    this.#clearQuery();
    this.#setStatus('');
    this.#render();
    this.ref.search.focus();
  }

  onSearch = (event) => {
    this.#query = event.target.value.trim().toLowerCase();
    this.#leaveViews();
    this.#setStatus('');
    this.#render();
  };

  /**
   * @param {string} key
   * @param {string} value
   */
  #chooseFilter(key, value) {
    let removing = this.#filters[key] === value;
    this.#filters = { ...this.#filters, [key]: removing ? 'all' : value };
    this.#leaveViews();
    this.#setStatus('');
    this.#render();
    focusByKey(this, `filter:${key}:${value}`);
  }

  /** @param {string} id */
  #pickFamily(id) {
    let closing = this.#familyId === id;
    if (closing) {
      this.#familyId = null;
    } else {
      this.#familyId = id;
      this.#comparing = false;
      this.#clearQuery();
    }
    this.#setStatus('');
    this.#render();
    focusByKey(this, `side-family:${id}`);
  }

  #currentVariant() {
    return this.#widget?.state?.themeVariant ?? null;
  }

  #currentMode() {
    return this.#widget?.state?.mode ?? null;
  }

  #isInUse = (entry) => canApply(entry)
    && entry.kind !== 'interface'
    && typeof entry.apply.variant === 'string'
    && entry.apply.variant === this.#currentVariant();

  /** @param {Record<string, any>} entry */
  #interfaceContext(entry) {
    return {
      active: entry.interfaceId === this.#activeInterfaceId,
      busy: this.#interfaceBusy,
      onUse: (entry) => this.#useInterface(entry),
      onReturn: () => this.#returnInterface(),
      onApprove: (entry) => this.#approveInterface(entry),
      onRevoke: (entry) => this.#revokeInterface(entry),
    };
  }

  #modeLabels() {
    return { dark: tPortal('themeGallery.modeDark'), light: tPortal('themeGallery.modeLight') };
  }

  #familyRecord(id) {
    if (id === OTHER_FAMILY) return { id, name: label('other'), description: null, task: null };
    return this.#families.get(id);
  }

  #shownEntries() {
    return this.#catalog.entries.filter((entry) => matchesFilters(entry, {
      filters: this.#filters,
      query: this.#query,
      families: this.#families,
    }));
  }

  #pickedEntries() {
    return this.#picks.ids.map((id) => this.#catalog.entries.find((entry) => entry.id === id)).filter(Boolean);
  }

  #context() {
    return {
      inUse: this.#isInUse,
      pickedIds: this.#picks.ids,
      onSelect: (id) => this.#select(id),
      onPick: (id) => this.#togglePick(id),
    };
  }

  #viewName() {
    if (this.#comparing) return 'compare';
    if (this.#familyId) return 'family';
    return this.#isFiltered() ? 'results' : 'overview';
  }

  #render() {
    if (!this.#catalog) return;
    if (this.#comparing && this.#picks.ids.length < COMPARE_MIN) this.#comparing = false;
    this.#showNotice(this.#catalog);
    this.#renderSide();
    this.#looks.render();
    renderTray(this.ref.tray, {
      entries: this.#comparing ? [] : this.#pickedEntries(),
      onOpen: () => this.#openCompare(),
      onClear: () => this.#clearPicks(),
    });
    this.#renderMain();
    this.#renderDetail();
    this.dataset.view = this.#viewName();
  }

  #renderSide() {
    renderSide(this.ref, {
      catalog: this.#catalog,
      familiesInOrder: this.#familiesInOrder(this.#catalog.entries),
      familyMap: this.#families,
      selected: this.#familyId,
      filters: this.#filters,
      onPickFamily: (id) => this.#pickFamily(id),
      onChooseFilter: (key, value) => this.#chooseFilter(key, value),
    });
  }

  /** @param {Record<string, any>[]} entries */
  #familiesInOrder(entries) {
    let known = [...this.#catalog.families];
    if (entries.some((entry) => familyKey(entry, this.#families) === OTHER_FAMILY)) {
      known.push(this.#familyRecord(OTHER_FAMILY));
    }
    return known;
  }

  #renderMain() {
    let view = this.#viewName();
    let shown = this.#shownEntries();
    renderMain(this.ref.grid, {
      view,
      shown: view === 'family' ? shown.filter((entry) => familyKey(entry, this.#families) === this.#familyId) : shown,
      total: this.#catalog.entries.length,
      entries: this.#pickedEntries(),
      family: this.#familyRecord(this.#familyId),
      familyContext: { ...this.#context(), selectedId: this.#selectedId, onBack: () => this.#closeFamily() },
      overview: {
        familiesFor: (entries) => this.#familiesInOrder(entries),
        allFamilies: this.#families,
        cardContext: (entry) => this.#cardContext(entry),
        context: this.#context(),
        selectedId: this.#selectedId,
        onOpenFamily: (id) => this.#openFamily(id),
      },
      cardFor: (entry) => ({ ...this.#cardContext(entry), task: taskLabel(this.#families.get(entry.family)) }),
      compare: {
        families: this.#families,
        inUse: this.#isInUse,
        onApply: (entry) => this.#apply(entry, null),
        onPick: (id) => this.#togglePick(id),
        onClose: () => this.#closeCompare(),
      },
      onClearAll: () => this.#clearAll(),
    });
  }

  #cardContext(entry) {
    return cardContext(entry, this.#context(), this.#selectedId);
  }

  #renderDetail() {
    let detail = this.ref.detail;
    let entry = this.#catalog.entries.find((item) => item.id === this.#selectedId);
    let shown = Boolean(entry) && !this.#comparing;
    detail.hidden = !shown;
    this.toggleAttribute('data-detail', shown);
    if (!shown) {
      detail.replaceChildren();
      return;
    }
    let family = this.#familyRecord(familyKey(entry, this.#families)) ?? { name: label('other'), task: null };
    let inUse = this.#isInUse(entry);
    renderDetail(detail, entry, {
      close: () => this.#closeDetail(),
      inUse,
      family: family.name,
      task: taskLabel(family),
      picked: this.#picks.has(entry.id),
      mode: modeFor(entry, { current: this.#currentMode(), chosen: this.#detailMode, inUse }),
      modeLabels: this.#modeLabels(),
      onMode: (mode) => this.#chooseMode(entry, mode),
      onApply: (mode) => this.#apply(entry, mode),
      onPick: (id) => this.#togglePick(id),
      onAdjust: () => this.#adjustColours(),
      interface: this.#interfaceContext(entry),
    });
  }

  /** Opens the Portal's own theme editor, the same way the theme widget does. */
  #adjustColours() {
    document.dispatchEvent(new CustomEvent('cascade-theme-open-full', { bubbles: true, composed: true }));
  }

  #select(id) {
    this.#keepFocus(() => {
      this.#selectedId = id;
      this.#detailMode = null;
    });
  }

  #closeDetail() {
    let id = this.#selectedId;
    this.#selectedId = null;
    this.#detailMode = null;
    this.#render();
    if (this.querySelector(`[data-focus-key="card:${CSS.escape(id)}"]`)) {
      focusByKey(this, `card:${id}`);
    } else {
      this.ref.search.focus();
    }
  }

  /**
   * On the look in use the mode switches at once; on another look it only chooses the mode for the use control.
   * @param {Record<string, any>} entry
   * @param {string} mode
   */
  #chooseMode(entry, mode) {
    if (this.#isInUse(entry)) {
      this.#apply(entry, mode);
      return;
    }
    this.#keepFocus(() => {
      this.#detailMode = mode;
    });
  }

  #togglePick(id) {
    let entry = this.#catalog.entries.find((item) => item.id === id);
    if (!entry) return;
    this.#keepFocus(() => {
      let outcome = this.#picks.toggle(id);
      if (outcome === 'full') this.#setStatus(label('compareFull'), 'error');
      else this.#setStatus(label(outcome === 'removed' ? 'pickRemoved' : 'pickAdded', { name: entry.name }));
    });
  }

  #clearPicks() {
    this.#picks.clear();
    this.#comparing = false;
    this.#keepFocus(() => {});
    this.ref.search.focus();
  }

  #openCompare() {
    if (this.#picks.ids.length < COMPARE_MIN) return;
    this.#comparing = true;
    this.#setStatus('');
    this.#render();
    focusByKey(this, 'compare-close');
  }

  #closeCompare() {
    this.#comparing = false;
    this.#setStatus('');
    this.#render();
    if (!focusByKey(this, 'compare-open')) this.ref.search.focus();
  }

  #openFamily(id) {
    this.#familyId = id;
    this.#render();
    focusByKey(this, 'family-back');
  }

  #closeFamily() {
    let id = this.#familyId;
    this.#familyId = null;
    this.#render();
    if (!focusByKey(this, `family:${id}`)) focusByKey(this, `side-family:${id}`);
  }

  /**
   * @param {Record<string, any>} entry
   * @param {string|null} mode
   */
  #apply(entry, mode) {
    if (entry.kind === 'interface') {
      this.#useInterface(entry);
      return;
    }
    if (!this.#widget) {
      this.#setStatus(tPortal('themeGallery.noWidget'), 'error');
      return;
    }
    this.#afterLook(this.#looks.apply(entry, mode));
  }

  /** @param {'applied' | 'failed' | 'none'} outcome */
  #afterLook(outcome) {
    this.#setStatus('');
    this.#render();
    focusByKey(this, outcome === 'applied' ? 'back' : 'fault-retry');
  }

  /**
   * Runs one interface action while the gallery is busy; the Portal's answer is re-read and shown. A gated action asks
   * first when text would be lost: while the question is open the gallery shows that state, "Stay" clears it, and
   * "Switch anyway" replaces it with the real outcome of the action.
   * @param {string} working
   * @param {() => Promise<InterfaceOutcome>} action
   * @param {boolean} [gated]
   */
  async #interfaceAction(working, action, gated = false) {
    this.#interfaceBusy = true;
    this.#setStatus(working, 'info');
    this.#render();
    /** @type {InterfaceOutcome} */
    let outcome;
    try {
      outcome = gated
        ? await guardedLeave(() => settleOutcome(action), {
          onStay: () => this.#clearHeldStatus(),
          onDone: (result) => this.#finishHeld(result),
        })
        : await action();
    } finally {
      this.#interfaceBusy = false;
    }
    if (outcome.held) {
      this.#setStatus(interfaceNoticeText('unsaved-text'), 'info');
      this.#render();
      return;
    }
    await this.#reportOutcome(outcome);
  }

  #clearHeldStatus() {
    if (!this.isConnected) return;
    this.#setStatus('', 'info');
    this.#render();
  }

  /** @param {{ message?: string, kind?: string }} outcome */
  #finishHeld(outcome) {
    this.#reportOutcome(outcome);
  }

  /**
   * Shows an action outcome in this gallery. When the action has taken the gallery out of the page (for example a return to
   * the standard interface), the outcome goes to the Portal notice, and every mounted gallery re-reads the Portal state.
   * @param {{ message?: string, kind?: string }} outcome
   * @returns {Promise<void>}
   */
  async #reportOutcome(outcome) {
    document.dispatchEvent(new CustomEvent(INTERFACE_STATE_EVENT));
    if (this.isConnected) {
      await this.#showOutcome(outcome);
      return;
    }
    showInterfaceNotice(null, { message: outcome.message ?? '' });
  }

  /** @param {{ message?: string, kind?: string }} outcome */
  async #showOutcome(outcome) {
    await this.#buildCatalog();
    this.#setStatus(outcome.message ?? '', outcome.kind ?? 'info');
    this.#render();
  }

  /** @param {Record<string, any>} entry */
  #useInterface(entry) {
    return this.#interfaceAction(label('interface.switching'), async () => {
      let result = await switchToInterfaceEntry(entry);
      if (result.state === 'theme') return { message: label('interface.switched', { name: entry.name }), kind: 'success' };
      if (result.reason === 'returned') return returnedOutcome(result);
      return { message: interfaceNoticeText(String(result.reason ?? 'theme-unavailable')), kind: 'error' };
    }, true);
  }

  #returnInterface() {
    return this.#interfaceAction(label('interface.returning'), async () => {
      let result = await returnFromInterface();
      if (result.saved === false) return { message: interfaceNoticeText('return-not-saved'), kind: 'error' };
      return { message: label('interface.returned'), kind: 'success' };
    }, true);
  }

  /** @param {Record<string, any>} entry */
  #approveInterface(entry) {
    return this.#interfaceAction(label('interface.approving'), async () => {
      let result = await approveInterfaceEntry(entry);
      if (result.ok) return { message: label('interface.approved', { name: entry.name }), kind: 'success' };
      return { message: label('interface.approveRefused', { reason: refusalText(result.reason) }), kind: 'error' };
    });
  }

  /** @param {Record<string, any>} entry */
  #revokeInterface(entry) {
    return this.#interfaceAction(label('interface.revoking'), async () => {
      if (this.#activeInterfaceId === entry.interfaceId) {
        let back = await returnFromInterface();
        if (activeInterfaceThemeId() === entry.interfaceId) {
          return { message: label('interface.revokeBlocked'), kind: 'error' };
        }
        if (back.saved === false) return { message: interfaceNoticeText('return-not-saved'), kind: 'error' };
      }
      let result = await revokeInterfaceEntry(entry);
      if (result.ok) return { message: label('interface.revoked', { name: entry.name }), kind: 'success' };
      return { message: label('interface.revokeRefused', { reason: refusalText(result.reason) }), kind: 'error' };
    }, true);
  }

  #closeFault() {
    this.#looks.closeFault();
    this.#render();
    this.ref.search.focus();
  }

  /** Keeps the current look and drops the remembered state. */
  #keep() {
    this.#looks.keep();
    this.#render();
    this.ref.search.focus();
  }

  #goBack() {
    let outcome = this.#looks.back();
    if (outcome === 'failed') {
      this.#setStatus(tPortal('themeGallery.backFailed'), 'error');
      this.#render();
      return;
    }
    let restored = outcome === 'restored';
    this.#setStatus(restored ? tPortal('themeGallery.backDone') : tPortal('themeGallery.nothingToGoBack'), restored ? 'success' : 'info');
    this.#render();
    this.ref.search.focus();
  }
}

ThemeGalleryPanel.template = tpl;
ThemeGalleryPanel.rootStyles = css;
ThemeGalleryPanel.reg('pg-theme-gallery-panel');
