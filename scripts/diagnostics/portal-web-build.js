import fs from 'node:fs';
import path from 'node:path';

/**
 * Check the built Portal entry and all recorded assets before a browser or desktop comparison.
 * @param {string} web Directory produced by scripts/build-web.js.
 * @returns {{hashedApp: string, target: string | string[], builtAt: string}} Build details for the report.
 * @throws {Error} If the manifest, HTML entry or files disagree.
 */
export function verifyPortalWebBuild(web) {
  let manifestPath = path.join(web, 'build-manifest.json');
  let htmlPath = path.join(web, 'index.html');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(htmlPath)) {
    throw new Error('Incomplete dist/web. Run npm run build first.');
  }
  let manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let { format, hashedApp, initialChunks, lazyChunks, outputs, target, builtAt } = manifest;
  let html = fs.readFileSync(htmlPath, 'utf8');
  if (format !== 'agent-portal-web-build-v1' || !Array.isArray(initialChunks) || !initialChunks.includes(hashedApp)
    || !Array.isArray(lazyChunks) || !Array.isArray(outputs) || !html.includes('src="' + hashedApp + '"')) {
    throw new Error('Rebuild dist/web. The manifest and HTML entry do not match.');
  }
  let files = new Set();
  for (let output of outputs) {
    if (path.isAbsolute(output.path) || output.path.split('/').includes('..')) throw new Error('Invalid manifest path.');
    let stat = fs.statSync(path.join(web, output.path), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== output.bytes) throw new Error('Rebuild dist/web. Invalid asset ' + output.path);
    files.add(output.path);
  }
  for (let chunk of ['index.html', ...initialChunks, ...lazyChunks]) {
    if (!files.has(chunk)) throw new Error('Missing manifest entry for ' + chunk);
  }
  return { hashedApp, target, builtAt };
}
