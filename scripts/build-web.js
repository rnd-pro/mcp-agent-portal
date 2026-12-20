import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { WEB_RUNTIME_ALIASES, copyBundledRuntimeAssets } from './web-runtime-assets.js';
import { PORTAL_THEME_DEFAULT_STATE, PORTAL_THEME_DEFAULT_STATE_ATTRIBUTE } from '../web/common/theme-defaults.js';

let repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let webRoot = path.join(repoRoot, 'web');
let distRoot = path.join(repoRoot, 'dist', 'web');

// app.js is the dashboard entry. It is content-hashed so it can be served with a
// long-lived immutable Cache-Control; the served index.html is rewritten to point
// at the hashed name.
let appEntry = 'app.js';

let sharedBuildOptions = {
  absWorkingDir: webRoot,
  alias: WEB_RUNTIME_ALIASES,
  bundle: true,
  format: 'esm',
  legalComments: 'none',
  logLevel: 'info',
  minify: true,
  outdir: distRoot,
  platform: 'browser',
  sourcemap: false,
  // Splitting keeps dynamically imported modules (the code engine) out of the start-up chunks.
  splitting: true,
  target: ['chrome120'],
};

async function copyStaticFiles(sourceDir = webRoot, targetDir = distRoot) {
  await mkdir(targetDir, { recursive: true });
  let entries = await readdir(sourceDir, { withFileTypes: true });
  for (let entry of entries) {
    let sourcePath = path.join(sourceDir, entry.name);
    let targetPath = path.join(targetDir, entry.name);
    if (entry.name.startsWith('.')) {
      continue;
    }
    if (entry.isDirectory()) {
      await copyStaticFiles(sourcePath, targetPath);
      continue;
    }
    if (entry.name.endsWith('.js') || entry.name.endsWith('.ctx') || entry.name.endsWith('.ctx.md')) {
      continue;
    }
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, await readFile(sourcePath));
  }
}

/**
 * The output files the entry loads before it runs (its static import closure), and the rest, which load on demand.
 * @param {import('esbuild').Metafile} metafile
 * @param {string} entryOutput output file name of the entry
 * @returns {{ initial: string[], lazy: string[] }}
 */
function splitInitialOutputs(metafile, entryOutput) {
  let byName = new Map(Object.entries(metafile.outputs)
    .filter(([outputPath]) => outputPath.endsWith('.js'))
    .map(([outputPath, meta]) => [path.basename(outputPath), meta]));
  let initial = new Set();
  let pending = [entryOutput];
  while (pending.length) {
    let name = pending.pop();
    if (initial.has(name) || !byName.has(name)) continue;
    initial.add(name);
    for (let item of byName.get(name).imports) {
      if (item.kind === 'import-statement' && !item.external) pending.push(path.basename(item.path));
    }
  }
  return {
    initial: [...initial].sort(),
    lazy: [...byName.keys()].filter((name) => !initial.has(name)).sort(),
  };
}

function resolveEntryOutput(metafile, entryName) {
  for (let [outputPath, meta] of Object.entries(metafile.outputs)) {
    if (meta.entryPoint === entryName) {
      return path.basename(outputPath);
    }
  }
  throw new Error(`Could not resolve hashed output for entry "${entryName}"`);
}

async function rewriteIndexHtml(hashedAppName) {
  let indexPath = path.join(distRoot, 'index.html');
  let html = await readFile(indexPath, 'utf8');
  let next = html.replace(/src="app\.js(?:\?[^"]*)?"/, `src="${hashedAppName}"`);
  if (next === html) {
    throw new Error('Failed to rewrite app.js script reference in dist index.html');
  }
  await writeFile(indexPath, next);
}

// Server-render the app shell at build time (SSG). Symbiote's SSR.init patches
// Node process globals (document/window/customElements), so it must never run in
// the live web-server request path — build-time is the isolated, one-shot place
// for it. The rendered <app-shell> markup is hydrated on the client via isoMode,
// so first paint shows the shell chrome before app.js finishes booting and the
// client reuses the server DOM instead of re-rendering it. Data-driven widgets
// (cascade-theme-widget, project-tabs) are left as empty mounts and rendered on
// the client; SSR-ing them would double-render since they do not opt into isoMode.
const SHELL_PLACEHOLDER = '<app-shell class="app-shell"></app-shell>';

// Symbiote SSR writes attribute values without escaping quotes, so the theme widget's JSON
// default-state would end at its first quote and the first visit would lose the Portal theme.
function escapeThemeDefaultState(shellHtml) {
  if (shellHtml.includes(PORTAL_THEME_DEFAULT_STATE_ATTRIBUTE)) return shellHtml;
  let unescaped = `default-state="${JSON.stringify(PORTAL_THEME_DEFAULT_STATE)}"`;
  if (!shellHtml.includes(unescaped)) {
    throw new Error('Failed to locate the theme widget default-state in the SSR shell');
  }
  return shellHtml.replaceAll(unescaped, PORTAL_THEME_DEFAULT_STATE_ATTRIBUTE);
}

async function injectSsrShell() {
  let { SSR } = await import('@symbiotejs/symbiote/node/SSR.js');
  let shellModuleUrl = pathToFileURL(path.join(webRoot, 'shell', 'AppShell.js')).href;
  await SSR.init();
  await import(shellModuleUrl);
  let shellHtml = escapeThemeDefaultState(await SSR.processHtml(SHELL_PLACEHOLDER));
  SSR.destroy();

  let indexPath = path.join(distRoot, 'index.html');
  let html = await readFile(indexPath, 'utf8');
  if (!html.includes(SHELL_PLACEHOLDER)) {
    throw new Error('Failed to locate <app-shell> placeholder in dist index.html');
  }
  await writeFile(indexPath, html.replace(SHELL_PLACEHOLDER, shellHtml));
}

// Precompress text assets at build time so the server can serve brotli/gzip with
// no runtime cost, negotiated via Accept-Encoding.
async function precompressAssets(dir = distRoot) {
  let entries = await readdir(dir, { withFileTypes: true });
  for (let entry of entries) {
    let fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await precompressAssets(fullPath);
      continue;
    }
    if (!entry.name.endsWith('.js') && !entry.name.endsWith('.css')) {
      continue;
    }
    let buffer = await readFile(fullPath);
    await writeFile(`${fullPath}.gz`, gzipSync(buffer, { level: 9 }));
    await writeFile(`${fullPath}.br`, brotliCompressSync(buffer, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buffer.length,
      },
    }));
  }
}

async function collectFiles(dir, base = dir) {
  let files = [];
  let entries = await readdir(dir, { withFileTypes: true });
  for (let entry of entries) {
    let fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(fullPath, base));
      continue;
    }
    let fileStat = await stat(fullPath);
    files.push({
      path: path.relative(base, fullPath).replaceAll(path.sep, '/'),
      bytes: fileStat.size,
    });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function writeBuildManifest({ hashedApp, chunks }) {
  let manifest = {
    format: 'agent-portal-web-build-v1',
    target: 'chrome120',
    entryPoints: [
      appEntry,
    ],
    hashedApp,
    initialChunks: chunks.initial,
    lazyChunks: chunks.lazy,
    outputs: await collectFiles(distRoot),
    builtAt: new Date().toISOString(),
  };
  await writeFile(
    path.join(distRoot, 'build-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

await rm(distRoot, { recursive: true, force: true });
await copyStaticFiles();

let appResult = await esbuild.build({
  ...sharedBuildOptions,
  // A comparison build labels the router's request without changing the production bundle or HTTP payload.
  plugins: process.argv.includes('--comparison') ? [{
    name: 'comparison-initiator',
    setup(build) {
      build.onLoad({ filter: /\/workspace-router\.js$/ }, async ({ path }) => {
        let source = await readFile(path, 'utf8');
        let call = `api('/api/skeleton', { projectId }, { signal: controller.signal })`;
        if (source.split(call).length !== 2) throw new Error('Cannot identify the project switch request');
        return { contents: source.replace(call, 'window.__portalMarkSkeleton?.(controller.signal);\n  ' + call) };
      });
    },
  }] : [],
  // Flat names keep every chunk next to the entry, where `import.meta.url` runtime assets are copied.
  entryNames: '[name]-[hash]',
  chunkNames: '[name]-[hash]',
  entryPoints: [appEntry],
  metafile: true,
});
let hashedApp = resolveEntryOutput(appResult.metafile, appEntry);
await copyBundledRuntimeAssets({
  metafile: appResult.metafile,
  workingDir: webRoot,
  bundleDir: distRoot,
});

await rewriteIndexHtml(hashedApp);
await injectSsrShell();
await precompressAssets();
await writeBuildManifest({
  hashedApp,
  chunks: splitInitialOutputs(appResult.metafile, hashedApp),
});
