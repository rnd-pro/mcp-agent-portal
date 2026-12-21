import { Symbiote } from '@symbiotejs/symbiote';
import { bindDesktopUpdateControl } from './desktop-update-control.js';
import { bindHostControls } from './host-controls.js';
import { retryUiSaves, watchUiSaves } from '../common/ui-state.js';
import shellTemplate from './app-shell.tpl.js';
import { applyThemeLabels } from '../common/chrome-labels.js';
import { tPortal } from '../common/localization.js';

export class AppShell extends Symbiote {
  constructor() {
    super();
    // Hydrate the build-time SSR markup instead of re-rendering the shell.
    this.isoMode = true;
  }

  // The build renders the shell in English; the localized control text is set in the browser.
  renderCallback() {
    applyThemeLabels(this.querySelector('cascade-theme-widget'));
    this.markEnvironment();
    this._stopDesktopUpdate = bindDesktopUpdateControl(this.ref.desktopUpdate);
    this._stopControls = bindHostControls(this.ref.hostControls);
    this.ref.saveRetry.onclick = retryUiSaves;
    this.ref.saveRetry.textContent = tPortal('hostControl.unsaved');
    this._stopSaves = watchUiSaves(error => {
      this.ref.saveRetry.hidden = !error;
      this.ref.saveRetry.title = error || '';
    });
  }

  /** @returns {void} */
  destroyCallback() {
    this._stopDesktopUpdate?.();
    this._stopControls?.();
    this._stopSaves?.();
  }

  // A Portal started as an isolated run on a synthetic profile says so for as long as the page is open: a
  // badge in the top bar and a prefix in the window title.
  async markEnvironment() {
    let environment = await fetch('/api/runtime/environment').then(response => response.json()).catch(() => null);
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
