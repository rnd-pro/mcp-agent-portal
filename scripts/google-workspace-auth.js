#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

import { readConfig } from '../src/node/config-store.js';
import { createWorkspaceService } from '../src/node/google-workspace/workspace-service.js';
import { portalStateDir } from '../src/node/ops/portal-paths.js';
import { defaultInstallationId } from '../src/node/plugins/tracker-queue/index.js';

const USAGE = `Usage: node scripts/google-workspace-auth.js <status|import <client.json>|authorize|sign-out>

The Google Workspace sign-in of a portal backend (the same as Settings > Google Workspace). The client id,
account and scopes live in <portal state>/google-workspace; the client secret and the refresh token in the
secret store (macOS Keychain). Set PORTAL_STATE_DIR to the desktop app's state folder to act for the app.
With a service account (\`auth\` in the settings), authorize reads the key from vault and mints a token.`;

function printStatus(service) {
  console.log(JSON.stringify({
    ...service.status(),
    installationId: defaultInstallationId(),
  }, null, 2));
}

let commands = {
  status: service => printStatus(service),
  import(service, file) {
    if (!file) throw new Error(USAGE);
    service.account.importClient({
      json: fs.readFileSync(file, 'utf8'),
    });
    console.log('Imported the OAuth client; its secret is in the secret store. You can delete the JSON file now.');
    printStatus(service);
  },
  async authorize(service) {
    let { url, completion } = await service.account.startAuthorization({
      scopes: service.requiredScopes(),
    });
    if (url) console.log(`Opening Google sign-in in the browser. If it does not open, visit:\n${url}`);
    let { account } = await completion;
    console.log(`Google access granted for ${account ?? 'an account without email'}.`);
    printStatus(service);
  },
  async 'sign-out'(service) {
    await service.account.signOut();
    console.log('Signed out; the stored Google token is removed.');
  },
};

let command = commands[process.argv[2]];
if (!command) {
  console.error(USAGE);
  process.exit(1);
}
try {
  let config = readConfig().plugins?.['google-workspace'] ?? {};
  await command(createWorkspaceService({
    dir: path.join(portalStateDir(), 'google-workspace'),
    auth: config.auth,
    permissions: config.permissions,
  }), process.argv[3]);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
