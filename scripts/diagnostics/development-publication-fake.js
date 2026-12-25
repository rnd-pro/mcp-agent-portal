// A local stand-in for GitHub and a synthetic candidate, for the publication tests and their rehearsal. The stand-in is a
// program that takes the place of `gh`: it keeps its state in one file and logs every call. No network, no real key.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { DESKTOP_PACKAGES, dependencyInventory, sha256 } from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';

const APP = 'Agent Portal.app';
const REPOSITORY = 'rnd-pro/mcp-agent-portal';

/** The program itself. It is copied out of this file, so it uses nothing from here. */
function fakeGh(stateFile, fs, crypto) {
  let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  let args = process.argv.slice(2);
  let route = args.at(-1).replace(`repos/${state.repository}/`, '');
  let fields = Object.fromEntries(args.flatMap((arg, index) => (['-f', '-F'].includes(arg) ? [args[index + 1].split(/=(.*)/s).slice(0, 2)] : [])));
  let method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
  let name = `${method} ${route.split('?')[0]}`;
  fs.appendFileSync(state.log, `${JSON.stringify({ name, fields, args, env: Object.keys(process.env).sort() })}\n`);
  let save = () => {
    let next = `${stateFile}.${process.pid}`;
    fs.writeFileSync(next, JSON.stringify(state));
    fs.renameSync(next, stateFile);
  };
  // The rehearsal ends the caller while a call is on its way: before or after GitHub did what it was asked.
  let hold = (when) => {
    if (state.hold?.when !== when || !name.startsWith(state.hold.name)) return;
    state.hold = null;
    save();
    fs.writeFileSync(`${state.held}.tmp`, String(process.pid));
    fs.renameSync(`${state.held}.tmp`, state.held);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    process.exit(1);
  };
  let answer = (value) => {
    save();
    hold('after');
    process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
    process.exit(0);
  };
  let refuse = (status, message) => {
    save();
    process.stdout.write(JSON.stringify({ message }));
    process.stderr.write(`gh: ${message} (HTTP ${status})\n`);
    process.exit(1);
  };
  let runOf = (workflow, more) => ({
    id: state.nextId++, run_attempt: 1, path: `.github/workflows/${workflow}`, head_repository: { full_name: state.repository }, ...more,
  });
  let publish = ({ 'inputs[run_id]': runId, 'inputs[commit]': commit, 'inputs[signature]': signature }) => {
    let conclusion = state.publish;
    let tag = `development-${state.version}`;
    let manifest = fs.readFileSync(state.manifest);
    if (conclusion === 'success') {
      let trusted = state.variables.APPROVED_DEVELOPMENT_SHA === commit && !state.releases.some(release => release.tag_name === tag)
        && crypto.verify(null, manifest, state.variables.DEVELOPMENT_ED25519_PUBLIC_KEY, Buffer.from(signature, 'base64'));
      if (!trusted) conclusion = 'failure';
    }
    state.publishRuns.push(runOf('development-publish.yml', {
      event: 'workflow_dispatch', display_title: `Publish reviewed ${commit} from run ${runId}`, status: 'completed', conclusion, polls: 1,
    }));
    if (conclusion !== 'success') return;
    let digest = bytes => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    state.releases.push({
      tag_name: tag, draft: false, prerelease: true, immutable: true, target_commitish: commit,
      assets: [['candidate.json', manifest], ['candidate.sig', `${signature}\n`], ['candidate.zip', fs.readFileSync(state.payload)]]
        .map(([asset, bytes]) => ({ name: asset, state: 'uploaded', digest: digest(bytes) })),
      ...state.release,
    });
  };
  // A run is seen once while it works before it is seen as completed.
  let seen = (runs) => {
    let shown = runs.map(({ polls = 0, ...run }) => (polls > 0 ? { ...run, status: 'in_progress', conclusion: null } : run));
    for (let run of runs) if (run.polls > 0) run.polls--;
    return { workflow_runs: shown };
  };

  if (state.offline) {
    state.offline--;
    save();
    process.stderr.write('error connecting to api.github.com\n');
    process.exit(1);
  }
  if (state.limited) {
    state.limited--;
    return refuse(403, 'API rate limit exceeded');
  }
  hold('before');
  let variable = /^environments\/([\w-]+)\/variables\/(\w+)$/.exec(route);
  if (state.denied && name.startsWith(state.denied)) return refuse(403, 'Resource not accessible');
  if (name === 'GET contents/package.json') return answer(JSON.stringify({ version: state.packageVersion ?? state.version }));
  let compared = /^GET compare\/([a-f0-9]{40})\.\.\.main$/.exec(name);
  if (compared) return answer({ status: state.onMain ? 'ahead' : 'diverged', base_commit: { sha: state.comparedBase ?? compared[1] } });
  if (name === 'GET releases') return answer(state.releases.map(release => release.tag_name).join('\n'));
  if (name === 'GET git/matching-refs/tags/development-') return answer(state.tags.map(tag => `refs/tags/${tag}`).join('\n'));
  if (name === 'GET immutable-releases') return answer({ enabled: state.immutable });
  if (variable && method === 'GET') return state.variables[variable[2]] ? answer({ value: state.variables[variable[2]] }) : refuse(404, 'Not Found');
  if (variable && method === 'PATCH') {
    state.variables[variable[2]] = fields.value;
    return answer('');
  }
  if (name === 'GET git/ref/heads/release/development') return answer({ object: { sha: state.branch } });
  if (name === 'PATCH git/refs/heads/release/development') {
    if (state.rules) return refuse(422, 'Repository rule violations found');
    if (state.diverged || fields.force !== 'false') return refuse(422, 'Update is not a fast forward');
    state.branch = fields.sha;
    let conclusion = state.variables.REVIEWED_DEVELOPMENT_SHA === fields.sha ? state.build : 'failure';
    if (conclusion !== 'never') {
      state.buildRuns.push(runOf('development-build.yml', {
        event: 'push', head_branch: 'release/development', head_sha: fields.sha, status: 'completed', conclusion, polls: 1,
      }));
    }
    return answer({ object: { sha: fields.sha } });
  }
  let rerun = /^POST actions\/runs\/(\d+)\/rerun$/.exec(name);
  if (rerun) {
    let run = state.buildRuns.find(item => item.id === Number(rerun[1]));
    if (state.rerun !== 'never') Object.assign(run, { run_attempt: run.run_attempt + 1, conclusion: state.build, polls: 1 });
    return answer('');
  }
  if (name === 'GET actions/workflows/development-build.yml/runs') return answer(seen(state.buildRuns));
  if (name === 'GET actions/workflows/development-publish.yml/runs') return answer(seen(state.publishRuns));
  if (/^GET actions\/runs\/\d+\/artifacts$/.test(name)) {
    let bytes = fs.readFileSync(state.artifact);
    let digest = state.artifactDigest ?? `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    return answer({
      total_count: 1,
      artifacts: [{ id: 7, name: new URLSearchParams(route.split('?')[1]).get('name'), size_in_bytes: state.artifactSize ?? bytes.length, digest, expired: false }],
    });
  }
  if (name === 'GET actions/artifacts/7/zip') {
    save();
    fs.writeSync(1, fs.readFileSync(state.artifact));
    process.exit(0);
  }
  if (name === 'POST actions/workflows/development-publish.yml/dispatches') {
    if (state.publish !== 'never') publish(fields);
    return answer('');
  }
  if (name === `GET releases/tags/development-${state.version}`) {
    let release = state.releases.find(item => item.tag_name === `development-${state.version}`);
    return release ? answer(release) : refuse(404, 'Not Found');
  }
  return refuse(404, `Unexpected call ${name}`);
}

/**
 * Write a small app bundle that passes the checks of the real staging, and the unsigned artifact a build would upload.
 * @param {string} dir new folder
 * @param {{commit: string, version: string, manifestChange?: Record<string, any>}} build
 * @returns {{artifact: string, manifest: string, payload: string}} file paths
 */
export function writeUnsignedArtifact(dir, { commit, version, manifestChange = {} }) {
  let resources = path.join(dir, 'app', APP, 'Contents', 'Resources', 'runtime');
  let portal = path.join(resources, 'agent-portal');
  let write = (file, content, mode = 0o644) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
  };
  let json = value => `${JSON.stringify(value)}\n`;
  let node = '#!/bin/sh\nexit 0\n';
  write(path.join(dir, 'app', APP, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleExecutable</key>\n<string>agent-portal</string></dict></plist>\n');
  write(path.join(dir, 'app', APP, 'Contents', 'MacOS', 'agent-portal'), node, 0o755);
  write(path.join(resources, 'node', 'bin', 'node'), node, 0o755);
  write(path.join(portal, 'index.js'), '');
  write(path.join(portal, 'src', 'node', 'server', 'backend.js'), '');
  write(path.join(portal, 'dist', 'web', 'index.html'), '<!doctype html>\n');
  write(path.join(portal, 'package.json'), json({ version }));
  write(path.join(portal, 'package-lock.json'), json({ version }));
  write(path.join(portal, 'node_modules', 'example', 'package.json'), json({ version: '1.0.0' }));
  for (let name of DESKTOP_PACKAGES) {
    write(path.join(portal, 'packages', name, 'package.json'), json({ version: '1.0.0' }));
    write(path.join(portal, 'packages', name, 'package-lock.json'), json({}));
  }
  let hash = '0'.repeat(64);
  let identity = {
    format: 1,
    commit,
    version,
    stateSchema: 1,
    schema: { min: 1, max: 1 },
    platform: 'darwin',
    arch: process.arch,
    node: { version: '24.11.1', sha256: sha256(node) },
    build: { rust: 'rustc synthetic', cargoLockSha256: hash, desktopLockSha256: hash },
    lockSha256: sha256(json({ version })),
    packages: Object.fromEntries(DESKTOP_PACKAGES.map(name => [name, { version: '1.0.0', commit: '3'.repeat(40), lockSha256: sha256(json({})) }])),
    dependencies: dependencyInventory(portal),
  };
  write(path.join(portal, 'release.json'), json(identity));
  let payload = path.join(dir, 'candidate.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-y', '-r', payload, APP], { cwd: path.join(dir, 'app') });
  let bytes = fs.readFileSync(payload);
  let manifest = path.join(dir, 'candidate.json');
  fs.writeFileSync(manifest, json({
    ...identity, notes: 'Synthetic build', ...manifestChange, payload: { bytes: bytes.length, sha256: sha256(bytes), ...manifestChange.payload },
  }));
  let artifact = path.join(dir, 'unsigned.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-0', artifact, 'candidate.json', 'candidate.zip'], { cwd: dir });
  return { artifact, manifest, payload };
}

/**
 * @param {string} dir new folder
 * @param {{commit: string, version: string, publicKey: string, manifestChange?: Record<string, any>}} options
 */
export function createFakeGithub(dir, { commit, version, publicKey, manifestChange }) {
  fs.mkdirSync(dir, { recursive: true });
  let stateFile = path.join(dir, 'github.json');
  let log = path.join(dir, 'calls.jsonl');
  let held = path.join(dir, 'held');
  let command = path.join(dir, 'gh');
  let read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  let set = change => fs.writeFileSync(stateFile, JSON.stringify({ ...(fs.existsSync(stateFile) ? read() : {}), ...change }));
  fs.writeFileSync(log, '');
  set({
    ...writeUnsignedArtifact(path.join(dir, 'build'), { commit, version, manifestChange }),
    repository: REPOSITORY,
    log,
    held,
    version,
    branch: '0'.repeat(40),
    build: 'success',
    publish: 'success',
    immutable: true,
    onMain: true,
    variables: { DEVELOPMENT_ED25519_PUBLIC_KEY: publicKey },
    buildRuns: [],
    publishRuns: [],
    releases: [],
    tags: ['development-1.0.0-alpha.1'],
    nextId: 100,
  });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(command, [
    `#!${process.execPath}`,
    "import fs from 'node:fs';",
    "import crypto from 'node:crypto';",
    `(${fakeGh.toString()})(${JSON.stringify(stateFile)}, fs, crypto);`,
  ].join('\n'), { mode: 0o755 });
  return {
    command,
    held,
    read,
    set,
    /** @returns {Array<{name: string, fields: Record<string, string>, args: string[], env: string[]}>} */
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    /** @returns {string[]} the calls that change something */
    writes() {
      return this.calls().map(call => call.name).filter(name => !name.startsWith('GET '));
    },
  };
}

/**
 * The place the app keeps its trusted public key in.
 * @param {string} stateDir
 * @param {string} pem
 * @returns {void}
 */
export function provisionPublicKey(stateDir, pem) {
  let folder = path.join(stateDir, 'runtime-continuity', 'desktop-updates');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(folder, 'trusted-public-key.pem'), pem, { mode: 0o600 });
}

/** Every form of a private key a leak could have. @param {string} file @returns {string[]} */
export function secretForms(file) {
  let pem = fs.readFileSync(file, 'utf8');
  let jwk = crypto.createPrivateKey(pem).export({ format: 'jwk' });
  let raw = Buffer.from(String(jwk.d), 'base64url');
  let body = pem.split('\n').filter(line => line && !line.startsWith('-----')).join('');
  return [body, raw.toString('hex'), raw.toString('base64'), String(jwk.d), raw.toString('latin1')];
}
