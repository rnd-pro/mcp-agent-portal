// The gates and the commands behind them, read from the npm scripts, so that the gate and `npm run` never differ.
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} Gate
 * @property {string[]} suites npm scripts, run one after another
 * @property {string} profile Agent Pool operation profile
 * @property {number} timeout execution limit in seconds
 */

/** @type {Record<string, Gate>} */
export const GATES = {
  fast: {
    suites: ['test:unit', 'test:integration'],
    profile: 'light-test',
    timeout: 900,
  },
  full: {
    suites: ['test:unit', 'test:integration', 'test:audit'],
    profile: 'heavy-test',
    timeout: 3600,
  },
  browser: {
    suites: ['test:browser'],
    profile: 'browser',
    timeout: 3600,
  },
};

/**
 * @typedef {object} Command
 * @property {string[]} args arguments of Node.js, without the test files
 * @property {string[]} files
 * @property {boolean} test
 */

/**
 * @param {string} root
 * @param {string} pattern
 * @returns {string[]}
 */
function expand(root, pattern) {
  let folder = path.posix.dirname(pattern);
  let [start, end] = path.posix.basename(pattern).split('*');
  return fs.readdirSync(path.join(root, folder))
    .filter((name) => name.startsWith(start) && name.endsWith(end))
    .sort()
    .map((name) => `${folder}/${name}`);
}

/**
 * The Node.js commands of an npm script. Node.js is started directly: a shell or npm between the operation and its
 * processes would not pass on every signal.
 * @param {string} root
 * @param {string} name
 * @returns {Command[]}
 */
export function commandsOf(root, name) {
  let script = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts?.[name];
  if (!script) throw new Error(`package.json has no script ${name}`);
  return script.split('&&').flatMap((part) => {
    let [program, ...args] = part.trim().split(/\s+/);
    if (program === 'npm' && args[0] === 'run' && args.length === 2) return commandsOf(root, args[1]);
    if (program !== 'node' || /['"$`|;<>&\\]/.test(part)) throw new Error(`The script ${name} has a part the gate cannot start: ${part.trim()}`);
    let isFile = (arg) => arg.endsWith('.test.js');
    return [{
      args: args.filter((arg) => !isFile(arg)),
      files: args.filter(isFile).flatMap((arg) => arg.includes('*') ? expand(root, arg) : [arg]),
      test: args.includes('--test'),
    }];
  });
}

/**
 * @typedef {object} Suite
 * @property {string} name
 * @property {Command[]} commands
 */

/**
 * The suites of a gate; the fast gate keeps only the given files.
 * @param {string} root
 * @param {string} gate
 * @param {string[]} files
 * @returns {Suite[]}
 */
export function suitesOf(root, gate, files) {
  let suites = GATES[gate].suites.map((name) => ({
    name,
    commands: commandsOf(root, name),
  }));
  if (gate !== 'fast') return suites;
  let known = new Set(suites.flatMap(({ commands }) => commands.flatMap((command) => command.files)));
  let foreign = files.filter((file) => !known.has(file));
  if (!files.length) throw new Error('The fast gate needs test files');
  if (foreign.length) throw new Error(`Not a test file of ${GATES.fast.suites.join(' or ')}: ${foreign.join(', ')}`);
  return suites.map(({ name, commands }) => ({
    name,
    commands: commands.map((command) => ({
      ...command,
      files: command.files.filter((file) => files.includes(file)),
    })).filter((command) => command.files.length),
  })).filter(({ commands }) => commands.length);
}
