import { normalizeLifecycleSettings } from '../workspace-lifecycle/settings.js';
import { MAIN_SETTING_KEYS, RightRefusal } from './rights.js';

const SOURCE = 'main-rights';

function lifecycleOf(sg) {
  return normalizeLifecycleSettings(sg.getSettings().workspaceLifecycle);
}

function write(sg, key, value) {
  let settings = normalizeLifecycleSettings({ ...lifecycleOf(sg), [key]: value });
  sg.setSettings({ workspaceLifecycle: settings }, SOURCE);
}

function checkedChange({ key, value }) {
  if (typeof key !== 'string' || !Object.hasOwn(MAIN_SETTING_KEYS, key)) {
    throw new RightRefusal('setting_not_open', `This setting is not open to MAIN. Supported: ${Object.keys(MAIN_SETTING_KEYS).join(', ')}`);
  }
  let { min, max } = MAIN_SETTING_KEYS[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RightRefusal('invalid_value', `${key} must be a number from ${min} to ${max}`);
  }
  return { key, value };
}

/** @type {import('./main-rights-service.js').RightHandler} */
export const settingsRight = {
  preview({ sg }, args) {
    let { key, value } = checkedChange(args);
    let before = lifecycleOf(sg)[key];
    if (before === value) throw new RightRefusal('no_change', 'The setting already has this value; nothing to change');
    return { target: `settings.${key}`, change: { key }, before, after: value };
  },

  apply({ sg }, { change, before, after }) {
    if (lifecycleOf(sg)[change.key] !== before) {
      throw new RightRefusal('changed_since', 'The setting changed after the preview; preview again');
    }
    write(sg, change.key, after);
  },

  undo({ sg }, { change, before, after }) {
    if (lifecycleOf(sg)[change.key] !== after) {
      throw new RightRefusal('changed_since', 'The setting changed after this change; undo is refused');
    }
    write(sg, change.key, before);
  },
};
