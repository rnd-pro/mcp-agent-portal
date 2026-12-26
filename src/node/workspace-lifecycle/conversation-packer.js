// The packing process, started by conversation-packer-process.js: one job after the other, at the lowest priority. Its
// PID and start time are in `packer.lock` of the archive, which also keeps a second one out.
import fs from 'node:fs/promises';
import os from 'node:os';

import { clearLeftovers, packConversation } from '../../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { syncFile, takeLock } from '../../../packages/agent-pool-mcp/src/runner/conversation-files.js';
import { listArchives } from '../../../packages/agent-pool-mcp/src/runner/conversation-records.js';

// A process cannot give itself a higher priority than it was started with.
if (os.getPriority() < os.constants.priority.PRIORITY_LOW) os.setPriority(os.constants.priority.PRIORITY_LOW);

let held = null;
let answer = null;

async function isOnly(folders) {
  await fs.mkdir(folders.archive, {
    recursive: true,
    mode: 0o700,
  });
  held ??= takeLock(folders, 'packer');
  return Boolean(held);
}

function askOwner() {
  return new Promise((resolve) => {
    answer = resolve;
    process.send({ type: 'ask' });
  });
}

// The archive has its name and the original is still in its place: without this note it stays there.
async function describeArchive({ archive }, sessionId, packedFor) {
  let { record, manifest } = (await listArchives(archive, sessionId)).at(-1);
  await fs.writeFile(`${record}.part`, JSON.stringify({
    ...manifest,
    packedFor,
  }), { mode: 0o600 });
  await syncFile(`${record}.part`);
  await fs.rename(`${record}.part`, record);
}

async function mayRemove(folders, sessionId) {
  let packedFor = await askOwner();
  if (packedFor && typeof packedFor === 'object') await describeArchive(folders, sessionId, packedFor);
  return Boolean(packedFor);
}

const JOBS = {
  clear: ({ folders }) => clearLeftovers(folders),
  pack: ({ folders, conversation }) => packConversation(folders, conversation, () => mayRemove(folders, conversation.sessionId)),
};

process.on('disconnect', () => process.exit());
process.on('exit', () => held?.());
process.on('message', async (message) => {
  if (message.type === 'answer') return answer(message.value);
  try {
    if (!await isOnly(message.folders)) return process.send({ error: 'another process is packing' }, () => process.exit(1));
    process.send({ result: await JOBS[message.type](message) ?? null });
  } catch (error) {
    process.send({ error: error.message });
  }
});
