#!/usr/bin/env node
import { createGoogleOAuth, googleAuthDir } from '../src/node/tracker-queue/google-auth.js';
import { defaultInstallationId } from '../src/node/plugins/tracker-queue/index.js';

const USAGE = `Usage: node scripts/tracker-google-auth.js <status|authorize|sign-out>

Google sign-in for the tracker queue's Google Sheets source. Credentials live in
<portal state>/google; set PORTAL_STATE_DIR to the desktop app's state folder to act for the app.`;

function printStatus(auth) {
  let status = auth.status();
  console.log(JSON.stringify({
    ...status,
    installationId: defaultInstallationId(),
  }, null, 2));
}

let commands = {
  status: auth => printStatus(auth),
  async authorize(auth) {
    let { url, completion } = await auth.startAuthorization();
    console.log(`Opening Google sign-in in the browser. If it does not open, visit:\n${url}`);
    let { account } = await completion;
    console.log(`Google access granted for ${account ?? 'an account without email'}.`);
    printStatus(auth);
  },
  async 'sign-out'(auth) {
    await auth.signOut();
    console.log('Signed out; the stored Google token is removed.');
  },
};

let command = commands[process.argv[2]];
if (!command) {
  console.error(USAGE);
  process.exit(1);
}
try {
  await command(createGoogleOAuth({
    dir: googleAuthDir(),
  }));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
