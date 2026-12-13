// Applies the provider theme tokens before the theme widget restores the stored mode and palette; defaults written
// after it would repaint a stored light mode dark. The built page already holds the widget's markup, and
// symbiote-ui/ui registers every component (the widget included) behind a top-level await, so this module imports
// the theme module directly instead of symbiote-ui/ui.
import { applyTheme, DEFAULT_PROVIDER_THEME } from 'symbiote-ui/themes/Theme.js';

applyTheme(document.documentElement, DEFAULT_PROVIDER_THEME);
document.documentElement.dataset.themeScope = 'default-provider';
