import { Symbiote } from '@symbiotejs/symbiote';
import 'symbiote-ui/themes/CascadeThemeEditor/CascadeThemeEditor.js';
import { applyThemeLabels } from '../../common/chrome-labels.js';
import tpl from './ThemeEditorPanel.tpl.js';
import css from './ThemeEditorPanel.css.js';

export class ThemeEditorPanel extends Symbiote {
  renderCallback() {
    applyThemeLabels(this.querySelector('cascade-theme-editor'));
  }
}

ThemeEditorPanel.template = tpl;
ThemeEditorPanel.rootStyles = css;
ThemeEditorPanel.reg('pg-theme-editor-panel');
