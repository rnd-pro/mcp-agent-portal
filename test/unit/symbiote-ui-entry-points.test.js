import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { WEB_RUNTIME_ALIASES } from '../../scripts/web-runtime-assets.js';

let ROOT = path.resolve(import.meta.dirname, '..', '..');
let WEB = path.join(ROOT, 'web');
let LIBRARY = path.join(ROOT, 'packages', 'symbiote-ui');
let LIBRARY_SKIP = new Set([
  'node_modules',
  'tests',
  'demo',
  'site',
  'docs',
  'scripts',
  'artifacts',
]);

/**
 * @param {string} dir
 * @param {Set<string>} [skip]
 * @returns {string[]}
 */
function listJsFiles(dir, skip = new Set()) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (skip.has(entry.name)) return [];
    let fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJsFiles(fullPath);
    return entry.name.endsWith('.js') ? [fullPath] : [];
  });
}

/**
 * @param {string} source
 * @returns {string[]}
 */
function registeredTags(source) {
  return [...source.matchAll(/\.reg\(\s*['"]([a-z][a-z0-9-]*-[a-z0-9-]+)['"]|customElements\.define\(\s*['"]([a-z][a-z0-9-]*-[a-z0-9-]+)['"]/g)]
    .map((match) => match[1] || match[2]);
}

let webFiles = listJsFiles(WEB);

test('web modules use narrow symbiote-ui entries instead of the umbrella', () => {
  for (let file of webFiles) {
    let source = fs.readFileSync(file, 'utf8');
    assert.equal(
      /(?:from|import)\s*\(?\s*['"]symbiote-ui(?:\/ui)?['"]/.test(source),
      false,
      `${path.relative(ROOT, file)} imports the symbiote-ui or symbiote-ui/ui umbrella`,
    );
  }
});

test('the browser import map covers every symbiote-ui specifier of web modules', () => {
  let indexHtml = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  let specifiers = new Set(webFiles.flatMap((file) => [
    ...fs.readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*['"](symbiote-ui\/[^'"]+)['"]/g),
  ].map((match) => match[1])));
  assert.ok(specifiers.size > 0);
  for (let specifier of specifiers) {
    assert.ok(indexHtml.includes(`"${specifier}":`), `web/index.html maps ${specifier}`);
  }
});

test('the web bundle registers every library element the Portal renders', async () => {
  let libraryTags = new Set(listJsFiles(LIBRARY, LIBRARY_SKIP)
    .flatMap((file) => registeredTags(fs.readFileSync(file, 'utf8'))));
  let result = await esbuild.build({
    absWorkingDir: WEB,
    alias: WEB_RUNTIME_ALIASES,
    entryPoints: ['app.js'],
    bundle: true,
    format: 'esm',
    splitting: true,
    outdir: path.join(ROOT, 'tmp', 'symbiote-ui-entry-points'),
    platform: 'browser',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  // Only modules that emit code count: a bundler drops a re-exported module that is not marked as side-effectful.
  let emittedInputs = new Set(Object.values(result.metafile.outputs).flatMap((output) => Object.entries(output.inputs)
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([input]) => input)));
  let runtimes = [...emittedInputs].filter(input => input.endsWith('/symbiote/core/Symbiote.js'));
  assert.equal(runtimes.length, 1, 'Portal and UI components must share one Symbiote runtime for itemize');
  let bundledTags = new Set([...emittedInputs]
    .map((input) => path.resolve(WEB, input))
    .filter((file) => file.startsWith(LIBRARY + path.sep))
    .flatMap((file) => registeredTags(fs.readFileSync(file, 'utf8'))));

  let missing = [];
  for (let file of webFiles) {
    let source = fs.readFileSync(file, 'utf8');
    for (let tag of libraryTags) {
      let rendered = source.includes(`<${tag} `) || source.includes(`<${tag}>`)
        || source.includes(`'${tag}'`) || source.includes(`"${tag}"`);
      if (rendered && !bundledTags.has(tag)) missing.push(`${path.relative(ROOT, file)}: ${tag}`);
    }
  }
  assert.deepEqual(missing, []);
});
