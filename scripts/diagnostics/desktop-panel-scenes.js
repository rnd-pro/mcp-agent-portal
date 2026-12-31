// Scene groups C, D1, D2, A10, B and H of the desktop panel rehearsal. Each scene is recorded by the scene callback of the driver.
import { all, button, disabled, enabled, hasText, INSTALL_WAIT_MS, PREPARE_WAIT_MS, text, TEXT, visible } from './desktop-panel-checks.js';

export async function runGroupC({ scene, pressLabel, typeSource }) {
  await scene('C1-load', 'warning gives reason and next step (bundled Agent Portal.app, remove portalDir)', (current) =>
    hasText('runtimeWarning', 'bundled Agent Portal.app')(current) && hasText('runtimeWarning', 'portalDir')(current));
  await pressLabel('Check Development releases');
  await scene('C2-check', 'release offered, Prepare update hidden, Preview and Install disabled, no approval text', (current) =>
    hasText('status', 'is available')(current)
    && !(button('Prepare update')(current)?.visible)
    && button('Preview installation')(current)?.enabled === false
    && button('Install and restart')(current)?.enabled === false
    && !((current.texts.status?.text ?? '') + (current.texts.error?.text ?? '')).includes('separate approval'));
  await typeSource('/nonexistent/agent-portal-source');
  await pressLabel('Stage release');
  await scene('C3-stage', 'reason shown, nothing staged, source and Check usable', (current) =>
    hasText('error', 'bundled Agent Portal.app')(current)
    && (current.texts.stagedText.text === '')
    && current.source?.enabled === true
    && button('Check Development releases')(current)?.enabled === true);
}

export async function runGroupD1({ scene, pressLabel }) {
  await pressLabel('Check Development releases');
  await scene('D1-check', 'release offered in the base build', (current) => hasText('status', 'is available')(current));
  await pressLabel('Prepare update');
  await scene('D1-prepare', 'literal "Release authenticated. Installation requires separate approval.", Preview and Install disabled', (current) =>
    current.texts.status.text === 'Release authenticated. Installation requires separate approval.'
    && button('Preview installation')(current)?.enabled === false
    && button('Install and restart')(current)?.enabled === false);
}

export async function runGroupD2({ scene, pressLabel }) {
  await scene('D2-load-failed-read', 'observe: failed status read visible or not (either answer is recorded)', () => true);
  await pressLabel('Check Development releases');
  await scene('D2-check', 'observe: offer shown after a failed status read', () => true);
  await pressLabel('Prepare update');
  await scene('D2-prepare', 'observe: dead end or enabled preview after a failed status read', () => true);
}

export async function runGroupA10({ ready, scene, pressLabel, offered }) {
  await pressLabel('Check Development releases');
  await offered();
  await pressLabel('Prepare update');
  await scene('A10a-prepared', 'prepared: Install enabled', all(
    enabled('Install and restart'),
    (current) => text(current, 'status') === TEXT.readyToInstall,
  ), { timeoutMs: PREPARE_WAIT_MS });
  await pressLabel('Install and restart', 2);
  await scene('A10b-requested', 'two clicks: one handover requested', (current) =>
    text(current, 'status').includes('requested') || text(current, 'status').includes(TEXT.committed),
  { timeoutMs: PREPARE_WAIT_MS });
  await scene('A10c-committed', 'after restart in the same page: Update installed line with the new version', (current) =>
    text(current, 'status').startsWith(TEXT.committed) && text(current, 'status').includes(ready.next.version),
  { timeoutMs: INSTALL_WAIT_MS });
}

export async function runGroupB({ ready, scene, pressLabel, offered }) {
  await pressLabel('Check Development releases');
  await offered();
  await pressLabel('Prepare update');
  await scene('B1a-prepared', 'prepared: Install enabled', all(
    enabled('Install and restart'),
    (current) => text(current, 'status') === TEXT.readyToInstall,
  ), { timeoutMs: PREPARE_WAIT_MS });
  await pressLabel('Install and restart');
  await scene('B1b-rolled-back', 'failed trial: rolled back literal, previous version shown', all(
    (current) => text(current, 'status') === TEXT.rolledBack,
    hasText('runtimeInfo', ready.version),
  ), { timeoutMs: INSTALL_WAIT_MS });
  await pressLabel('Check Development releases');
  await scene('B2a-check-again', 'Check offers the release again, Prepare visible', all(
    hasText('status', 'is available'),
    visible('Prepare update'),
  ));
  await pressLabel('Prepare update');
  await scene('B2b-prepare-again', 'Prepare can be pressed again: Install enabled (not pressed)', all(
    enabled('Install and restart'),
    (current) => text(current, 'status') === TEXT.readyToInstall,
  ), { timeoutMs: PREPARE_WAIT_MS });
}

export async function runGroupH({ ready, scene, pressLabel, typeSource }) {
  await typeSource(ready.badReleaseDir);
  await pressLabel('Stage release');
  await scene('H1-stage-bad-signature', 'release signed by another key through Stage release: signature text, Install disabled, source and Check enabled', all(
    (current) => text(current, 'error') === TEXT.signatureInvalid,
    disabled('Install and restart'),
    enabled('Check Development releases'),
    (current) => current.source?.enabled === true,
  ), { timeoutMs: PREPARE_WAIT_MS });
  await typeSource(ready.releaseDir);
  await pressLabel('Stage release');
  await scene('H3-stage-good', 'good source after the failure: Verified line, Install enabled, not pressed', all(
    (current) => text(current, 'status') === TEXT.readyToInstall,
    enabled('Install and restart'),
  ), { timeoutMs: PREPARE_WAIT_MS });
}
