import Symbiote from '@symbiotejs/symbiote';
import template from './CodeNavList.tpl.js';
import css from './CodeNavList.css.js';

/**
 * @typedef {object} CodeNavItem
 * @property {string} [group] a heading shown above the item
 * @property {string} [label] the item text; an item without one is a heading only
 * @property {string} [detail]
 * @property {any} [target] what a click opens, passed back in `code-nav-select`
 */

/**
 * The result list of a navigation command in the Code panel: references, outline, calls or changed files. All
 * text comes from the host. A click sends `code-nav-select` with the item's target.
 */
export class CodeNavList extends Symbiote {
  /** @type {CodeNavItem[]} */
  _items = [];

  init$ = {
    heading: '',
    note: '',
    closeLabel: '',
    items: [],
    onClose: () => this.close(),
    onItemClick: (event) => {
      let item = this._items[Number(event.currentTarget?.dataset.index)];
      if (!item?.target) return;
      this.dispatchEvent(new CustomEvent('code-nav-select', {
        bubbles: true,
        detail: item.target,
      }));
    },
  };

  initCallback() {
    this.hidden = true;
    this.setAttribute('role', 'region');
  }

  /**
   * @param {{ heading: string, note?: string, items?: CodeNavItem[], label: string, closeLabel: string }} content
   */
  show({ heading, note = '', items = [], label, closeLabel }) {
    this._items = items;
    this.setAttribute('aria-label', label);
    this.$.closeLabel = closeLabel;
    this.$.heading = heading;
    this.$.note = note;
    this.$.items = items.map((item, index) => ({
      group: item.group || '',
      label: item.label || '',
      detail: item.detail || '',
      index: String(index),
    }));
    this.hidden = false;
  }

  close() {
    this.hidden = true;
    this.$.items = [];
    this._items = [];
  }
}

CodeNavList.template = template;
CodeNavList.rootStyles = css;
CodeNavList.reg('pg-code-nav-list');
