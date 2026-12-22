import Symbiote, { html } from '@symbiotejs/symbiote';

class ChatAutocompleteItem extends Symbiote {
  init$ = {
    index: -1,
    icon: '',
    label: '',
    hint: '',
    active: false,
    '+itemClass': () => (this.$.active ? 'autocomplete-item active' : 'autocomplete-item'),
    onSelect: () => {
      this.dispatchEvent(new CustomEvent('autocomplete-select', {
        bubbles: true,
        detail: { index: this.$.index },
      }));
    },
  };
}

ChatAutocompleteItem.template = html`
  <div ${{ className: '+itemClass', '@data-index': 'index', onclick: 'onSelect' }}>
    <span class="material-symbols-outlined">{{icon}}</span>
    <span class="autocomplete-item-label">{{label}}</span>
    <span class="autocomplete-item-hint">{{hint}}</span>
  </div>
`;
ChatAutocompleteItem.reg('pg-chat-autocomplete-item');

class ChatAutocompletePopup extends Symbiote {
  init$ = {
    header: '',
    items: [],
  };
}

ChatAutocompletePopup.template = html`
  <div class="autocomplete-header">{{header}}</div>
  <div class="autocomplete-list" itemize="items" item-tag="pg-chat-autocomplete-item"></div>
`;
ChatAutocompletePopup.rootStyles = /* css */ `
pg-chat-autocomplete,
pg-chat-autocomplete > .autocomplete-list,
pg-chat-autocomplete-item {
  display: contents;
}
`;
ChatAutocompletePopup.reg('pg-chat-autocomplete');

export class ChatAutocomplete {
  constructor(opts) {
    this.popup = opts.popupEl;
    this.textarea = opts.textareaEl;
    this.onAttachFile = opts.onAttachFile;
    this.onInsertWorkflow = opts.onInsertWorkflow;

    this._visible = false;
    this._items = [];
    this._index = -1;
    this._trigger = null;
    this._startPos = 0;
    this._view = null;
    this._onSelect = (event) => {
      event.stopPropagation();
      this._index = Number(event.detail?.index);
      this.select();
    };
  }

  get isVisible() {
    return this._visible;
  }

  check(value, cursorPos) {
    let before = value.substring(0, cursorPos);
    let atMatch = before.match(/@([\w./\-]*)$/);
    let slashMatch = before.match(/^\/([\w]*)$/);

    if (atMatch) {
      this._trigger = '@';
      this._startPos = cursorPos - atMatch[0].length;
      this._show(atMatch[1]);
    } else if (slashMatch) {
      this._trigger = '/';
      this._startPos = 0;
      this._show(slashMatch[1]);
    } else {
      this.hide();
    }
  }

  async _show(query) {
    let items = [];
    if (this._trigger === '/') {
      items = [
        { label: 'publish', hint: 'Cross-project publication', icon: 'rocket_launch' },
      ];
      if (query) items = items.filter((item) => item.label.startsWith(query));
    } else if (this._trigger === '@') {
      try {
        let res = await fetch('/api/files/list');
        if (res.ok) {
          let data = await res.json();
          items = (data.files || []).map((file) => ({
            label: file.path || file,
            hint: file.type || 'file',
            icon: file.type === 'directory' ? 'folder' : 'description',
          }));
        }
      } catch (error) {
        console.warn('[ChatAutocomplete] file list fetch failed:', error.message);
      }

      if (items.length === 0) {
        items = [{ label: query || 'path/to/file', hint: 'type a path', icon: 'description' }];
      }
      if (query) items = items.filter((item) => item.label.toLowerCase().includes(query.toLowerCase()));
      items = items.slice(0, 12);
    }

    this._items = items;
    this._index = items.length > 0 ? 0 : -1;
    this._render();
  }

  hide() {
    this._visible = false;
    this._items = [];
    this._index = -1;
    if (this._view?.isConnected) {
      this._view.set$({ items: [] });
    }
    if (this.popup) this.popup.classList.remove('visible');
  }

  _ensureView() {
    if (!this.popup) return null;
    if (this._view && this._view.parentElement === this.popup) return this._view;
    if (this._view) {
      this._view.removeEventListener('autocomplete-select', this._onSelect);
    }
    let existing = this.popup.querySelector('pg-chat-autocomplete');
    let view = existing || document.createElement('pg-chat-autocomplete');
    if (!existing) {
      this.popup.replaceChildren(view);
    }
    view.removeEventListener('autocomplete-select', this._onSelect);
    view.addEventListener('autocomplete-select', this._onSelect);
    this._view = view;
    return view;
  }

  _render() {
    if (!this.popup) return;
    if (this._items.length === 0) {
      this.hide();
      return;
    }
    this._visible = true;
    let header = this._trigger === '@' ? 'Files' : 'Workflows';
    let rows = this._items.map((item, index) => ({
      index,
      icon: item.icon,
      label: item.label,
      hint: item.hint,
      active: index === this._index,
    }));
    let view = this._ensureView();
    if (view) {
      if (view.isConnected && view.$) {
        view.set$({ header, items: rows });
      } else {
        view.$ = { header, items: rows };
      }
    }
    this.popup.classList.add('visible');
  }

  navigate(dir) {
    if (this._items.length === 0) return;
    this._index = (this._index + dir + this._items.length) % this._items.length;
    this._render();
  }

  select() {
    let item = this._items[this._index];
    if (!item) return;

    let ta = this.textarea;
    let value = ta.value;

    if (this._trigger === '@') {
      let before = value.substring(0, this._startPos);
      let after = value.substring(ta.selectionStart);
      let newVal = before + after;
      if (this.onAttachFile) this.onAttachFile(newVal, item.label);
    } else if (this._trigger === '/') {
      let newVal = '/' + item.label + ' ';
      if (this.onInsertWorkflow) this.onInsertWorkflow(newVal);
    }

    this.hide();
    ta.focus();
  }
}
