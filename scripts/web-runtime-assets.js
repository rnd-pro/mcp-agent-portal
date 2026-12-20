import { copyFile } from 'node:fs/promises';
import path from 'node:path';

// esbuild resolves aliases from absWorkingDir. The app and linked UI packages need one element registry.
export const WEB_RUNTIME_ALIASES = {
  '@symbiotejs/symbiote': '@symbiotejs/symbiote',
};

/**
 * Files that a bundled module loads at runtime through `new URL('./file', import.meta.url)`.
 * After bundling, `import.meta.url` is the bundle URL, so each file is served next to the bundle.
 */
export const BUNDLED_RUNTIME_ASSETS = [
  {
    module: 'symbiote-ui/canvas/ForceLayout.js',
    asset: 'ForceWorker.js',
  },
];

/**
 * Copies the runtime files of the bundled modules into the bundle folder.
 * @param {object} options
 * @param {{ inputs: Record<string, unknown> }} options.metafile esbuild metafile of the bundle
 * @param {string} options.workingDir esbuild absWorkingDir that the metafile input paths are relative to
 * @param {string} options.bundleDir folder of the bundle output
 * @returns {Promise<string[]>} copied file names
 */
export async function copyBundledRuntimeAssets({ metafile, workingDir, bundleDir }) {
  let copied = [];
  let inputs = Object.keys(metafile.inputs).map((input) => input.replaceAll('\\', '/'));
  for (let { module, asset } of BUNDLED_RUNTIME_ASSETS) {
    let input = inputs.find((candidate) => candidate === module || candidate.endsWith(`/${module}`));
    if (!input) continue;
    let source = path.join(path.resolve(workingDir, path.dirname(input)), asset);
    await copyFile(source, path.join(bundleDir, asset));
    copied.push(asset);
  }
  return copied;
}
