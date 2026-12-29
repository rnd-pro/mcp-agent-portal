// The shared device-like responses for interface themes. The host imports this module only when a theme starts and
// passes `createDeviceResponse` to the theme's activate(); the theme never imports it. See docs/interface-themes.md.
export { createDeviceResponse } from './controller.js';
export { PART_KINDS, STATES } from './values.js';
