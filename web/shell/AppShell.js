import { Symbiote } from '@symbiotejs/symbiote';
import { bindDesktopUpdateControl } from './desktop-update-control.js';
import { bindHostControls } from './host-controls.js';
import { retryUiSaves, watchUiSaves } from '../common/ui-state.js';
import shellTemplate from './app-shell.tpl.js';
import { applyThemeLabels } from '../common/chrome-labels.js';
import { tPortal } from '../common/localization.js';
import { stateSync } from '../state-sync.js';
import { bindThemeGalleryEntry } from './theme-gallery-entry.js';

export class AppShell extends Symbiote {
  init$ = {
    versionBannerHidden: true,
    versionBannerPrefix: '',
    versionBannerAction: 'refresh the page',
    saveRetryHidden: true,
    saveRetryTitle: '',
    saveRetryLabel: '',
    onVersionReload: (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      location.reload();
    },
    onSaveRetry: () => {
      retryUiSaves();
    },
  };

  constructor() {
    super();
    // Hydrate the build-time SSR markup instead of re-rendering the shell.
    this.isoMode = true;
  }

  // The build renders the shell in English; the localized control text is set in the browser.
  renderCallback() {
    let themeWidget = /** @type {HTMLElement} */ (this.querySelector('cascade-theme-widget'));
    applyThemeLabels(themeWidget);
    this._stopGalleryEntry = bindThemeGalleryEntry(themeWidget);
    this.markEnvironment();
    this._stopDesktopUpdate = bindDesktopUpdateControl(this.ref.desktopUpdate);
    this._stopControls = bindHostControls(this.ref.hostControls);
    this.$.saveRetryLabel = tPortal('hostControl.unsaved');
    this._stopSaves = watchUiSaves((error) => {
      this.$.saveRetryHidden = !error;
      this.$.saveRetryTitle = error || '';
    });
    this._stopVersionMismatch = stateSync.onVersionMismatch((mismatch) => {
      if (!mismatch) {
        this.$.versionBannerHidden = true;
        return;
      }
      this.$.versionBannerPrefix = `Agent Portal was updated (v${mismatch.displayVersion}). Please `;
      this.$.versionBannerHidden = false;
    });
  }

  /** @returns {void} */
  destroyCallback() {
    this._stopDesktopUpdate?.();
    this._stopControls?.();
    this._stopGalleryEntry?.();
    this._stopSaves?.();
    this._stopVersionMismatch?.();
  }

  // A Portal started as an isolated run on a synthetic profile says so for as long as the page is open: a
  // badge in the top bar and a prefix in the window title.
  async markEnvironment() {
    let environment = await fetch('/api/runtime/environment').then((response) => response.json()).catch(() => null);
    if (!environment?.synthetic) return;
    let badge = this.ref.envBadge;
    badge.textContent = tPortal('host.syntheticBadge');
    badge.title = tPortal('host.syntheticTitle', { runId: environment.runId ?? '-' });
    badge.hidden = false;
    let prefix = `[${tPortal('host.syntheticBadge')}] `;
    if (!document.title.startsWith(prefix)) document.title = `${prefix}${document.title}`;
  }
}

AppShell.template = shellTemplate;
AppShell.reg('app-shell');
