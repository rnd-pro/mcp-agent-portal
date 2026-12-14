import { Symbiote } from '@symbiotejs/symbiote';
import shellTemplate from './app-shell.tpl.js';
import { applyThemeLabels } from '../common/chrome-labels.js';

export class AppShell extends Symbiote {
  constructor() {
    super();
    // Hydrate the build-time SSR markup instead of re-rendering the shell.
    this.isoMode = true;
  }

  // The build renders the shell in English; the localized control text is set in the browser.
  renderCallback() {
    applyThemeLabels(this.querySelector('cascade-theme-widget'));
  }
}

AppShell.template = shellTemplate;
AppShell.reg('app-shell');
