#!/usr/bin/env node
// Sets the missing number formats of the named tracker tasks in a Google Sheets tracker. A dry run is the default; a
// write needs --apply. It sets formats only, on cells that have none when it reads them right before the write.
import path from 'node:path';

import { readConfig } from '../src/node/config-store.js';
import { createWorkspaceService } from '../src/node/google-workspace/workspace-service.js';
import { createServiceRegistry } from '../src/node/plugins/plugin-services.js';
import { portalStateDir } from '../src/node/ops/portal-paths.js';
import '../src/node/tracker-queue/google-sheets-source.js';
import { createTaskSource } from '../src/node/tracker-queue/task-sources.js';

const USAGE = `Usage: node scripts/tracker-format-repair.js --spreadsheet <id> --sheet <tab> --task-ids <ID,ID,...>
  --format <Column=progress|date|datetime,...> [--id-column <Task ID>] [--number-column <Task #>] [--apply]

Sets the number format of the named tasks' cells that have none. Without --apply it only lists the cells. The run
refuses when a named Task ID has no row or more than one. The notRepaired list names a Task # stored as text and a
computed cell without its formula; these items are listed and not changed. After --apply, written lists the cells that
were set. It uses the Google sign-in of the portal (see
scripts/google-workspace-auth.js) and only the REST access of the tracker.`;

function optionOf(args, name, fallback = '') {
  let index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1] ?? '';
}

function parseKinds(text) {
  return Object.fromEntries(text.split(',').filter(Boolean).map(pair => {
    let [column, kind] = pair.split('=');
    return [column.trim(), (kind ?? '').trim()];
  }));
}

let args = process.argv.slice(2);
let spreadsheetId = optionOf(args, '--spreadsheet');
let sheet = optionOf(args, '--sheet');
let taskIds = optionOf(args, '--task-ids').split(',').map(id => id.trim()).filter(Boolean);
let kinds = parseKinds(optionOf(args, '--format'));
let idField = optionOf(args, '--id-column', 'Task ID');
let numberField = optionOf(args, '--number-column', 'Task #');
let apply = args.includes('--apply');

if (!spreadsheetId || !sheet || !taskIds.length || !Object.keys(kinds).length) {
  console.error(USAGE);
  process.exit(1);
}

try {
  let config = readConfig().plugins?.['google-workspace'] ?? {};
  let workspace = createWorkspaceService({
    dir: path.join(portalStateDir(), 'google-workspace'),
    auth: config.auth,
    permissions: config.permissions,
  });
  let services = createServiceRegistry();
  services.provide('googleWorkspace', workspace);
  let source = createTaskSource({
    type: 'google-sheets',
    spreadsheetId,
    sheet,
    access: 'rest',
  }, {
    services,
  });
  let result = await source.repairFormats({
    idField,
    numberField,
    kinds,
    taskIds,
    apply,
  });
  console.log(JSON.stringify({
    mode: apply ? 'apply' : 'dry-run',
    ...result,
  }, null, 2));
  if (result.refused.length) process.exit(2);
} catch (error) {
  console.error(`Format repair failed: ${error.message}`);
  process.exit(1);
}
