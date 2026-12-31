// Shared constants, wait limits and state checks for the desktop panel rehearsal scenes.
// A check receives one state() snapshot of the rendered panel and returns true when the scene holds.
export const DESKTOP = '/api/runtime/continuity/desktop';
export const GROUPS = ['C', 'D1', 'D2', 'A', 'A10', 'B', 'H'];
export const READY_WAIT_MS = 180000;
export const SCENE_WAIT_MS = 60000;
export const PREPARE_WAIT_MS = 180000;
export const INSTALL_WAIT_MS = 600000;
export const TEXT = {
  managed: 'Managed desktop bundle',
  statusFailed: 'Could not read the desktop update status',
  readyToInstall: 'Verified. Press Install and restart to apply it.',
  stale: 'The prepared installation is out of date. Nothing was replaced. Preview the installation again.',
  drainTimeout: 'Running work did not reach a safe stopping point in time. Nothing was replaced and work continues. Try again later.',
  rolledBack: 'The update failed and the previous version was restored. Work continues with it. Check for updates before trying again.',
  committed: 'Update installed.',
  signatureInvalid: 'The signature does not match the key this app trusts. Nothing was installed. Check for updates again or choose another source. If it repeats, report the release to its publisher.',
};
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export let button = (label) => (current) => current.buttons.find((entry) => entry.label === label);
export let hasText = (name, needle) => (current) => (current.texts[name]?.text ?? '').includes(needle);
export let text = (current, name) => current.texts[name]?.text ?? '';
export let enabled = (label) => (current) => button(label)(current)?.enabled === true;
export let disabled = (label) => (current) => button(label)(current)?.enabled === false;
export let visible = (label) => (current) => button(label)(current)?.visible === true;
export let all = (...checks) => (current) => checks.every((check) => check(current));
