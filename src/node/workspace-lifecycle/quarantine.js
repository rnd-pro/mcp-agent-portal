import fs from 'node:fs/promises';
import path from 'node:path';

import { digestTree } from './digest.js';
import { assertIdentifier } from './layout.js';

const MANIFEST_FILE = 'manifest.json';
const PAYLOAD_DIR = 'payload';

// Quarantine moves a whole owned directory into `trash/<entryId>/payload`, with a manifest beside it that
// records the content digest. Restore and purge both re-derive the digest before acting, so a copy that
// changed inside trash is never put back or deleted silently.

/**
 * @param {{
 *   source: string,
 *   layout: { previews: string, artifacts: string, trash: string },
 *   entryId: string,
 *   now: number,
 *   retentionMs: number
 * }} options
 * @returns {Promise<{ ok: true, entry: object } | { ok: false, error: string }>}
 */
export async function quarantinePath({ source, layout, entryId, now, retentionMs }) {
  let resolved = path.resolve(source);
  let inBucket = [layout.previews, layout.artifacts].some(bucket => resolved.startsWith(bucket + path.sep));
  if (!inBucket) {
    return { ok: false, error: `Refusing to quarantine "${resolved}": it is outside the managed buckets` };
  }
  let stat = await fs.lstat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    return { ok: false, error: `Refusing to quarantine "${resolved}": it is not an existing directory` };
  }
  let trashPath = path.join(layout.trash, assertIdentifier(entryId));
  if (await fs.lstat(trashPath).catch(() => null)) {
    return { ok: false, error: `Trash entry "${entryId}" already exists` };
  }

  let content = await digestTree(resolved);
  let entry = {
    id: entryId,
    source: resolved,
    trashPath,
    quarantinedAt: now,
    retainUntil: now + retentionMs,
    digest: content.digest,
    bytes: content.bytes,
    fileCount: content.fileCount,
  };
  await fs.mkdir(trashPath);
  await fs.writeFile(path.join(trashPath, MANIFEST_FILE), `${JSON.stringify(entry, null, 2)}\n`);
  await fs.rename(resolved, path.join(trashPath, PAYLOAD_DIR));
  return { ok: true, entry };
}

/**
 * @param {{ entry: { trashPath: string } }} options
 * @returns {Promise<{ ok: true, source: string } | { ok: false, error: string }>}
 */
export async function restoreQuarantined({ entry }) {
  let loaded = await loadEntry(entry.trashPath);
  if (!loaded.ok) return loaded;
  let { manifest, payloadPath } = loaded;

  if (await fs.lstat(manifest.source).catch(() => null)) {
    return { ok: false, error: `Cannot restore: "${manifest.source}" already exists` };
  }
  let verified = await verifyPayload(payloadPath, manifest);
  if (!verified.ok) return verified;

  await fs.mkdir(path.dirname(manifest.source), { recursive: true });
  await fs.rename(payloadPath, manifest.source);
  let restored = await verifyPayload(manifest.source, manifest);
  if (!restored.ok) return restored;
  await fs.rm(entry.trashPath, { recursive: true, force: true });
  return { ok: true, source: manifest.source };
}

/**
 * @param {{ entry: { trashPath: string }, now: number }} options
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
export async function purgeQuarantined({ entry, now }) {
  let loaded = await loadEntry(entry.trashPath);
  if (!loaded.ok) return loaded;
  let { manifest, payloadPath } = loaded;

  if (now < manifest.retainUntil) {
    return { ok: false, error: `Cannot purge "${manifest.id}": retention runs until ${manifest.retainUntil}` };
  }
  let verified = await verifyPayload(payloadPath, manifest);
  if (!verified.ok) return verified;

  await fs.rm(entry.trashPath, { recursive: true, force: true });
  return { ok: true };
}

async function loadEntry(trashPath) {
  let raw = await fs.readFile(path.join(trashPath, MANIFEST_FILE), 'utf-8').catch(() => null);
  if (raw === null) {
    return { ok: false, error: `Trash entry "${trashPath}" has no manifest` };
  }
  return { ok: true, manifest: JSON.parse(raw), payloadPath: path.join(trashPath, PAYLOAD_DIR) };
}

async function verifyPayload(payloadPath, manifest) {
  let actual = await digestTree(payloadPath).catch(() => null);
  if (!actual) {
    return { ok: false, error: `Payload of "${manifest.id}" is missing at "${payloadPath}"` };
  }
  if (actual.digest !== manifest.digest) {
    return { ok: false, error: `Content digest mismatch for "${manifest.id}": the quarantined copy changed` };
  }
  return { ok: true };
}
