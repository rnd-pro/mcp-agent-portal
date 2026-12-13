// @ctx lint-service.ctx
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORTAL_CONFIG = fileURLToPath(new URL('../../../eslint.config.js', import.meta.url));
const CONFIG_NAMES = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
];

/** @type {Map<string, object>} one ESLint instance per project root */
let eslintInstances = new Map();
let ESLintClass = null;
let eslintAvailable = null;

/**
 * The project's own flat config, else the Portal's, so a project without one still gets diagnostics.
 * @param {string} projectRoot
 * @returns {string}
 */
export function resolveLintConfig(projectRoot) {
  let own = CONFIG_NAMES.map((name) => path.join(projectRoot, name)).find((file) => existsSync(file));
  return own || PORTAL_CONFIG;
}

/**
 * Lazy-load ESLint (devDependency — may not be installed in production).
 * @param {string} projectRoot
 * @returns {Promise<object|null>}
 */
async function getEslint(projectRoot) {
  if (eslintAvailable === false) return null;
  if (eslintInstances.has(projectRoot)) return eslintInstances.get(projectRoot);

  try {
    ESLintClass ||= (await import('eslint')).ESLint;
    let eslint = new ESLintClass({
      cwd: projectRoot,
      overrideConfigFile: resolveLintConfig(projectRoot),
    });
    eslintAvailable = true;
    eslintInstances.set(projectRoot, eslint);
    return eslint;
  } catch {
    eslintAvailable = false;
    console.error('🟡 [lint] ESLint not available — install with: npm i -D eslint');
    return null;
  }
}

/**
 * Lint a single file with the configuration of the project it belongs to and return structured diagnostics.
 * @param {string} filePath — absolute path to file
 * @param {{ projectRoot?: string }} [options] the project root that contains the file
 * @returns {Promise<object[]>} array of result objects with messages
 */
export async function lintFile(filePath, { projectRoot = process.cwd() } = {}) {
  let eslint = await getEslint(projectRoot);
  if (!eslint) {
    return [{ filePath, messages: [], errorCount: 0, warningCount: 0, unavailable: true }];
  }

  // Resolve relative paths against project root
  let absPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectRoot, filePath);

  try {
    let results = await eslint.lintFiles([absPath]);
    return results.map((r) => ({
      filePath: r.filePath,
      messages: r.messages.map((m) => ({
        line: m.line,
        column: m.column,
        endLine: m.endLine,
        endColumn: m.endColumn,
        severity: m.severity, // 1=warn, 2=error
        message: m.message,
        ruleId: m.ruleId,
      })),
      errorCount: r.errorCount,
      warningCount: r.warningCount,
    }));
  } catch (err) {
    console.error(`🟡 [lint] Error linting ${filePath}:`, err.message);
    return [{ filePath: absPath, messages: [], errorCount: 0, warningCount: 0, error: err.message }];
  }
}

export default lintFile;
