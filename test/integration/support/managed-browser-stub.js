// The gate fixture has no managed browser: an isolated test home never holds the installation of the account.
// This preload answers for it in the started gates, so that their order, reuse and waiting can be tested.
import { registerHooks } from 'node:module';

const STUB = `export let managedPlaywrightStatus = () => ({
  available: true,
  browserExecutable: process.execPath,
  version: 'fixture',
  browserRevision: 'fixture',
});
export let withManagedPlaywrightGate = (operation) => operation();
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.endsWith('/browser/managed-playwright.js')) return nextResolve(specifier, context);
    return {
      url: `data:text/javascript,${encodeURIComponent(STUB)}`,
      shortCircuit: true,
    };
  },
});
