/**
 * Browser check of the dependency graph in the installed mode, where the router and the graph request the tree independently.
 * Needs a local Chrome (CHROME_PATH) and a built dist/web: npm run test:browser.
 */
import { testGraphRecovery } from './support/graph-recovery.js';

testGraphRecovery({ cycle: false });
