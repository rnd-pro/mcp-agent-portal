// Scene group A of the desktop panel rehearsal: managed install path, failure cases, drain timeout and recovery.
import fs from 'node:fs';
import path from 'node:path';
import { all, delay, disabled, enabled, hasText, PREPARE_WAIT_MS, text, TEXT, visible, DESKTOP } from './desktop-panel-checks.js';
import { simulateDrainTimeout, underRehearsalRoot } from './desktop-panel-page.js';

export async function runGroupA({ page, ready, rows, restores, scene, pressLabel, typeSource, state, readyCount, offered }) {
  await scene('A1-load', 'managed bundle line, no warning, no error', all(
    hasText('runtimeInfo', TEXT.managed),
    (current) => text(current, 'runtimeWarning') === '' && text(current, 'error') === '',
  ));

  await page.intercept([`*${DESKTOP}`], (request) => (request.method === 'GET' ? 'fail' : 'continue'));
  await page.send('Page.reload', { ignoreCache: true });
  await delay(1500);
  await scene('A2-failed-read', 'status read fails: error shows the reason, Retry visible, Prepare not offered', all(
    (current) => text(current, 'error').startsWith(TEXT.statusFailed),
    visible('Retry'),
    (current) => !visible('Prepare update')(current),
  ));
  await page.resetIntercept();
  await pressLabel('Retry');
  await scene('A2b-retry', 'after Retry: error gone, managed mode shown', all(
    (current) => text(current, 'error') === '',
    hasText('runtimeInfo', TEXT.managed),
  ));

  await pressLabel('Check Development releases');
  await scene('A3-check', 'release offered, Prepare update visible, Install disabled', all(
    hasText('status', 'is available'),
    visible('Prepare update'),
    disabled('Install and restart'),
  ));

  let good = path.join(ready.releaseDir, 'candidate.zip');
  let copy = path.join(path.dirname(ready.releaseDir), 'candidate.zip.good');
  fs.copyFileSync(good, copy);
  restores.push(() => fs.copyFileSync(copy, good));
  let bytes = fs.readFileSync(good);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  fs.writeFileSync(good, bytes);
  await pressLabel('Prepare update');
  await scene('A4-bad-hash', 'flipped archive byte: visible error, Install disabled, Check and source enabled', all(
    (current) => text(current, 'error') !== '',
    disabled('Install and restart'),
    enabled('Check Development releases'),
    (current) => current.source?.enabled === true,
  ), { timeoutMs: PREPARE_WAIT_MS });
  fs.copyFileSync(copy, good);
  fs.rmSync(copy, { force: true });
  restores.length = 0;

  await typeSource(ready.badReleaseDir);
  await pressLabel('Stage release');
  await scene('A5-bad-signature', 'release signed by another key: visible error, Install disabled, source editable', all(
    (current) => text(current, 'error') !== '',
    disabled('Install and restart'),
    (current) => current.source?.enabled === true,
  ), { timeoutMs: PREPARE_WAIT_MS });

  await typeSource(ready.releaseDir);
  await pressLabel('Stage release');
  await scene('A6a-stage-good', 'source changed to the good folder: Verified line, Install enabled without Preview', all(
    (current) => text(current, 'status') === TEXT.readyToInstall,
    enabled('Install and restart'),
  ), { timeoutMs: PREPARE_WAIT_MS });
  await pressLabel('Check Development releases');
  await scene('A6b-check-again', 'Check clears the selection: offer shown, staged line empty, Install disabled', all(
    hasText('status', 'is available'),
    (current) => text(current, 'stagedText') === '',
    disabled('Install and restart'),
  ));
  await pressLabel('Prepare update');
  await scene('A6c-prepare-again', 'Prepare update again: Install enabled', all(
    enabled('Install and restart'),
    (current) => text(current, 'status') === TEXT.readyToInstall,
  ), { timeoutMs: PREPARE_WAIT_MS });

  let parent = path.dirname(ready.installedApp);
  if (!underRehearsalRoot(parent)) throw new Error(`Refusing to change ${parent}: outside the rehearsal root.`);
  let mode = fs.statSync(parent).mode & 0o777;
  fs.chmodSync(parent, 0o555);
  restores.push(() => fs.chmodSync(parent, mode));
  await pressLabel('Check Development releases');
  await scene('A7a-check-unwritable', 'parent folder of the installed app is unwritable: Check still answers', all(
    hasText('status', 'is available'),
    enabled('Prepare update'),
  ));
  await pressLabel('Prepare update');
  await scene('A7b-prepare-unwritable', 'prepare with unwritable parent: literal message at this press, or the verified state', (current) =>
    enabled('Check Development releases')(current)
    && (text(current, 'error') !== '' || text(current, 'status') === TEXT.readyToInstall));
  let installable = (await state()).buttons.find((entry) => entry.label === 'Install and restart')?.enabled === true;
  if (installable) {
    await pressLabel('Install and restart');
    await scene('A7c-install-unwritable', 'install with unwritable parent: literal refusal, nothing replaced, no handover', (current) =>
      text(current, 'error') !== '' || text(current, 'status').includes('requested'), { timeoutMs: PREPARE_WAIT_MS });
  } else {
    await scene('A7c-install-unwritable', 'Install not enabled at prepare: no handover possible', (current) =>
      disabled('Install and restart')(current) && text(current, 'error') !== '');
  }
  fs.chmodSync(parent, mode);
  restores.length = 0;
  let handoversBefore = readyCount();
  let installedStill = fs.existsSync(ready.installedApp);
  fs.appendFileSync(rows, `A7d-after-restore | mode restored, installed app present, no handover record | `
    + `handovers=${handoversBefore} installedApp=${installedStill} | ${handoversBefore === 0 && installedStill ? 'ok' : 'FAIL'} | real\n`);

  await pressLabel('Check Development releases');
  await offered();
  await pressLabel('Prepare update');
  await scene('A7e-prepare-after-restore', 'after restoring the mode the release can be prepared again', all(
    enabled('Install and restart'),
    (current) => text(current, 'status') === TEXT.readyToInstall,
  ), { timeoutMs: PREPARE_WAIT_MS });

  let plan = await fetch(`http://127.0.0.1:${ready.port}${DESKTOP}/plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ digest: ready.next.digest }),
  });
  console.log(`A8 plan POST status ${plan.status}`);
  await pressLabel('Install and restart');
  await scene('A8a-stale-preview', 'a new plan made the page preview stale: literal stale message, no handover', all(
    (current) => text(current, 'error') === TEXT.stale,
  ), { timeoutMs: PREPARE_WAIT_MS });
  let noHandover = readyCount() === 0;
  fs.appendFileSync(rows, `A8b-no-handover | no handover record after the stale press | handovers=${readyCount()} | ${noHandover ? 'ok' : 'FAIL'} | real\n`);
  await pressLabel('Preview installation');
  await scene('A8c-preview-again', 'Preview again: Install enabled', all(
    enabled('Install and restart'),
    (current) => text(current, 'status') === TEXT.readyToInstall,
  ), { timeoutMs: PREPARE_WAIT_MS });

  await page.evaluate(`(${simulateDrainTimeout.toString()})()`);
  await pressLabel('Install and restart');
  await scene('A9a-drain-timeout-simulated', 'start answered as drain_timeout: drainTimeout text, Preview enabled, nothing replaced', all(
    (current) => text(current, 'error') === TEXT.drainTimeout,
    enabled('Preview installation'),
  ), { timeoutMs: PREPARE_WAIT_MS, mode: 'simulated' });
  await pressLabel('Preview installation');
  await scene('A9b-after-drain', 'after drain timeout: Preview again and Install enabled (no dead end)', all(
    enabled('Install and restart'),
    (current) => text(current, 'status') === TEXT.readyToInstall,
  ), { timeoutMs: PREPARE_WAIT_MS });
}
