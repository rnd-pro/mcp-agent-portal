/**
 * Browser check of the dependency graph with the windowed protocol. The mode is fixed per process, hence the own file.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { testGraphRecovery } from './support/graph-recovery.js';

testGraphRecovery({ cycle: true });
