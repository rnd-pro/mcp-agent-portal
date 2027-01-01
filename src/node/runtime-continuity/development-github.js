// GitHub calls through the signed-in GitHub CLI of the owner. The list for Development publication is closed:
// the repository, the branch, the two variables and the two workflows are fixed here, and only the publication workflow
// makes a release, always a prerelease. There is no call that creates a tag, a release or a run of another workflow.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { RightRefusal } from '../main-rights/rights.js';
import { validVersion } from './desktop-candidate-manifest.js';
import { containedInMain } from './development-releases.js';

const REPOSITORY = 'rnd-pro/mcp-agent-portal';
const API = `repos/${REPOSITORY}`;
const GH_API = ['api', '--hostname', 'github.com'];
const TAG_PREFIX = 'development-';
const BUILD_WORKFLOW = 'development-build.yml';
const PUBLISH_WORKFLOW = 'development-publish.yml';
const CALL_LIMIT_MS = 60_000;
const DOWNLOAD_LIMIT_MS = 15 * 60_000;
const OUTPUT_LIMIT = 32 * 1024 * 1024;
const PASSED_VARIABLES = ['HOME', 'USER', 'PATH', 'GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'NO_PROXY'];

export const DEVELOPMENT_BRANCH = 'release/development';
export const REVIEW_VARIABLE = Object.freeze({ environment: 'development-review', name: 'REVIEWED_DEVELOPMENT_SHA' });
export const APPROVAL_VARIABLE = Object.freeze({ environment: 'development-publication', name: 'APPROVED_DEVELOPMENT_SHA' });
const KEY_VARIABLE = Object.freeze({ environment: 'development-publication', name: 'DEVELOPMENT_ED25519_PUBLIC_KEY' });

/** A call that may work later: the network, a limit or a fault of GitHub. */
export class GithubUnavailable extends Error {}

/**
 * @typedef {object} WorkflowRun
 * @property {number} id
 * @property {number} run_attempt
 * @property {string} status
 * @property {string|null} conclusion
 * @property {string} display_title
 *
 * @typedef {{id: number, name: string, size_in_bytes: number, digest: string, expired: boolean}} BuildArtifact
 * @typedef {{draft: boolean, prerelease: boolean, immutable: boolean, target_commitish: string,
 *   assets: Array<{name: string, state: string, digest: string}>}} PublishedRelease
 */

/** @param {string} version @returns {string} */
export function releaseTag(version) {
  return `${TAG_PREFIX}${version}`;
}

/** @param {{commit: string, runId: number}} build @returns {string} the run name development-publish.yml gives itself */
export function publishTitle({ commit, runId }) {
  return `Publish reviewed ${commit} from run ${runId}`;
}

function childEnv() {
  let passed = PASSED_VARIABLES.filter(name => process.env[name]).map(name => [name, process.env[name]]);
  return { ...Object.fromEntries(passed), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
}

/** @param {string} stdout @param {string} stderr */
function failureOf(stdout, stderr) {
  let status = Number(/\(HTTP (\d{3})\)/.exec(stderr)?.[1]) || null;
  let message = '';
  try {
    message = String(JSON.parse(stdout).message ?? '').slice(0, 200);
  } catch { /* no answer of GitHub */ }
  return { status, message };
}

/** @param {{status: number|null, message: string}} failure @returns {Error} */
function errorOf({ status, message }) {
  let limited = status === 429 || (status === 403 && /rate limit/i.test(message));
  if (status === null || status >= 500 || limited) return new GithubUnavailable(`GitHub is not available (${status ?? 'no answer'})`);
  if (status === 401 || status === 403) return new RightRefusal('github_denied', `The GitHub sign-in of this Mac may not do this step (${message})`);
  return new RightRefusal('github_refused', `GitHub refused a step (${status}: ${message})`);
}

/** @param {string} command @param {string} api */
function repositoryApi(command, api) {
  /**
   * @param {string} route
   * @param {{args?: string[], missing?: null, raw?: boolean, refused?: (failure: {status: number|null, message: string}) => Error|null}} [options]
   *   `missing`: the answer for a thing that does not exist
   * @returns {Promise<any>}
   */
  return function call(route, { args = [], raw = false, refused, ...rest } = {}) {
    return new Promise((resolve, reject) => {
      let options = { env: childEnv(), timeout: CALL_LIMIT_MS, maxBuffer: OUTPUT_LIMIT, encoding: /** @type {'utf8'} */ ('utf8') };
      execFile(command, [...GH_API, ...args, `${api}/${route}`], options, (error, stdout, stderr) => {
        if (!error) {
          try {
            return resolve(raw || !stdout ? stdout : JSON.parse(stdout));
          } catch {
            return reject(new GithubUnavailable('GitHub gave no readable answer'));
          }
        }
        if (/** @type {any} */ (error).code === 'ENOENT') return reject(new RightRefusal('gh_missing', 'The GitHub CLI (gh) is not installed'));
        let failure = failureOf(stdout, stderr);
        if (failure.status === 404 && 'missing' in rest) return resolve(rest.missing);
        reject(refused?.(failure) ?? errorOf(failure));
      });
    });
  };
}

/** @param {string} repository @param {string} route @param {string[]} [args] @returns {Promise<any>} */
async function pullRequestCall(repository, route, args = []) {
  if (typeof repository !== 'string' || !/^[a-z\d][a-z\d_-]{0,38}\/(?!\.+$)[\w.-]{1,100}$/i.test(repository)
    || /\.git$/i.test(repository)) {
    throw new RightRefusal('invalid_repository', 'Expected a GitHub repository in owner/name form.');
  }
  let call = repositoryApi('gh', `repos/${repository}`);
  let result = await call(route, { args });
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new GithubUnavailable('GitHub gave no object');
  return result;
}

/** @param {number} number @returns {string} */
function pullRoute(number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new RightRefusal('invalid_pull', 'Expected a positive pull request number.');
  return `pulls/${number}`;
}

/** @param {unknown} sha @returns {boolean} */
function isCommit(sha) {
  return typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);
}

/** The caller checks project permission and the pull request's target before requesting a merge. */
export function createPullRequestGithub() {
  return {
    /** @param {string} repository @param {number} number @returns {Promise<any>} */
    async pull(repository, number) {
      return pullRequestCall(repository, pullRoute(number));
    },

    /** @param {string} repository @param {number} number @param {string} head @returns {Promise<any>} */
    async merge(repository, number, head) {
      if (!isCommit(head)) throw new RightRefusal('invalid_head', 'Expected a full pull request head SHA.');
      return pullRequestCall(repository, `${pullRoute(number)}/merge`, [
        '--method', 'PUT', '-f', `sha=${head}`, '-f', 'merge_method=merge',
      ]);
    },

    /** @param {string} repository @param {string} sha @returns {Promise<string[]>} */
    async parents(repository, sha) {
      if (!isCommit(sha)) throw new RightRefusal('invalid_commit', 'Expected a full commit SHA.');
      let commit = await pullRequestCall(repository, `git/commits/${sha}`);
      if (commit.sha !== sha || !Array.isArray(commit.parents) || commit.parents.some(parent => !isCommit(parent?.sha))) {
        throw new GithubUnavailable('GitHub did not identify the commit and its parents');
      }
      return commit.parents.map(parent => parent.sha);
    },

    /**
     * The actual commit of main. The base of a pull request can keep an older one after main has moved.
     * @param {string} repository
     * @returns {Promise<string>}
     */
    async mainTip(repository) {
      let ref = await pullRequestCall(repository, 'git/ref/heads/main');
      if (ref.ref !== 'refs/heads/main' || ref.object?.type !== 'commit' || !isCommit(ref.object.sha)) {
        throw new GithubUnavailable('GitHub did not identify the commit of main');
      }
      return ref.object.sha;
    },
  };
}

/** @param {{command?: string}} [options] the GitHub CLI */
export function createDevelopmentGithub({ command = 'gh' } = {}) {
  let call = repositoryApi(command, API);

  function variableRoute({ environment, name }) {
    return `environments/${environment}/variables/${name}`;
  }

  async function setVariable(variable, commit) {
    await call(variableRoute(variable), { args: ['--method', 'PATCH', '-f', `value=${commit}`] });
  }

  async function runsOf(workflow, query) {
    let { workflow_runs: runs } = await call(`actions/workflows/${workflow}/runs?per_page=100&${query}`);
    return runs.filter(run => run.path === `.github/workflows/${workflow}` && run.head_repository?.full_name === REPOSITORY);
  }

  return {
    /** @returns {Promise<string|null>} the version of the root package.json at a commit */
    async versionAt(commit) {
      let text = await call(`contents/package.json?ref=${commit}`, { args: ['-H', 'Accept: application/vnd.github.raw+json'], raw: true });
      try {
        let { version } = JSON.parse(text);
        return validVersion(version) ? version : null;
      } catch {
        return null;
      }
    },

    /** @returns {Promise<boolean>} whether the published main branch contains the commit */
    async commitOnMain(commit) {
      if (!/^[a-f0-9]{40}$/.test(commit)) return false;
      // The second page leaves out the list of changed files.
      let comparison = await call(`compare/${commit}...main?per_page=1&page=2`, { missing: null });
      return Boolean(comparison) && containedInMain(commit, comparison);
    },

    /** @returns {Promise<string[]>} every version that has a Development tag or release, a draft included */
    async usedVersions() {
      let list = route => call(route, { args: ['--paginate', '--jq', '.[] | .tag_name // .ref'], raw: true });
      let names = await Promise.all([list('releases?per_page=100'), list(`git/matching-refs/tags/${TAG_PREFIX}?per_page=100`)]);
      let versions = names.join('\n').split('\n').map(name => name.replace(/^refs\/tags\//, ''))
        .filter(name => name.startsWith(TAG_PREFIX)).map(name => name.slice(TAG_PREFIX.length)).filter(validVersion);
      return [...new Set(versions)];
    },

    /** @returns {Promise<string|null>} the public key the publication workflow checks with, as PEM */
    async publicationKey() {
      return (await call(variableRoute(KEY_VARIABLE), { missing: null }))?.value ?? null;
    },

    /** @returns {Promise<boolean>} */
    async releasesAreImmutable() {
      return (await call('immutable-releases', { missing: null }))?.enabled === true;
    },

    /** @returns {Promise<string>} the commit of the build branch */
    async branchHead() {
      let ref = await call(`git/ref/heads/${DEVELOPMENT_BRANCH}`, { missing: null });
      if (!ref) throw new RightRefusal('branch_missing', `The branch ${DEVELOPMENT_BRANCH} does not exist`);
      return ref.object.sha;
    },

    /** Move the build branch forward, never back and never by force. */
    async forwardBranch(commit) {
      await call(`git/refs/heads/${DEVELOPMENT_BRANCH}`, {
        args: ['--method', 'PATCH', '-f', `sha=${commit}`, '-F', 'force=false'],
        refused: ({ status, message }) => {
          if (status !== 422 && status !== 409) return null;
          return /fast.forward/i.test(message)
            ? new RightRefusal('not_fast_forward', `The commit is not ahead of ${DEVELOPMENT_BRANCH}`)
            : new RightRefusal('branch_rules', `The rules of ${DEVELOPMENT_BRANCH} refuse the push (${message})`);
        },
      });
    },

    setReviewed: commit => setVariable(REVIEW_VARIABLE, commit),
    setApproved: commit => setVariable(APPROVAL_VARIABLE, commit),

    /** @returns {Promise<WorkflowRun|null>} the newest build of the commit */
    async buildRun(commit) {
      let runs = await runsOf(BUILD_WORKFLOW, `event=push&head_sha=${commit}`);
      return runs.filter(run => run.event === 'push' && run.head_sha === commit && run.head_branch === DEVELOPMENT_BRANCH)
        .sort((a, b) => b.id - a.id)[0] ?? null;
    },

    /** Start a failed build again: the same run gets a new attempt. */
    async rerunBuild(runId) {
      await call(`actions/runs/${runId}/rerun`, { args: ['--method', 'POST'], raw: true });
    },

    /** @returns {Promise<BuildArtifact|null>} the one unsigned artifact of a build */
    async unsignedArtifact({ commit, runId, attempt }) {
      let name = `unsigned-${commit}-${attempt}`;
      let { total_count: count, artifacts } = await call(`actions/runs/${runId}/artifacts?name=${name}`);
      return count === 1 && artifacts[0].name === name ? artifacts[0] : null;
    },

    /**
     * @param {number} id
     * @param {string} file new file
     * @param {number} bytes the announced size
     * @returns {Promise<void>}
     */
    async downloadArtifact(id, file, bytes) {
      let child = spawn(command, [...GH_API, `${API}/actions/artifacts/${id}/zip`], {
        env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: DOWNLOAD_LIMIT_MS,
      });
      let size = 0;
      let bound = new Transform({
        transform(chunk, _encoding, done) {
          size += chunk.length;
          done(size > bytes ? new Error('The artifact is larger than announced') : null, chunk);
        },
      });
      try {
        let [[code]] = await Promise.all([
          once(child, 'close'),
          pipeline(child.stdout, bound, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 })),
        ]);
        if (code !== 0 || size !== bytes) throw new Error('The artifact is incomplete');
      } catch {
        child.kill();
        throw new GithubUnavailable('The build artifact could not be downloaded');
      }
    },

    /** @returns {Promise<WorkflowRun[]>} the publication runs of a build, newest first */
    async publishRuns(build) {
      let runs = await runsOf(PUBLISH_WORKFLOW, 'event=workflow_dispatch&branch=main');
      return runs.filter(run => run.display_title === publishTitle(build)).sort((a, b) => b.id - a.id);
    },

    /** Start the publication workflow of the main branch. */
    async startPublish({ commit, runId, signature }) {
      await call(`actions/workflows/${PUBLISH_WORKFLOW}/dispatches`, {
        args: ['--method', 'POST', '-f', 'ref=main', '-f', `inputs[run_id]=${runId}`, '-f', `inputs[commit]=${commit}`,
          '-f', `inputs[signature]=${signature}`],
        raw: true,
      });
    },

    /** @returns {Promise<PublishedRelease|null>} */
    async release(version) {
      return call(`releases/tags/${releaseTag(version)}`, { missing: null });
    },
  };
}

/** @typedef {ReturnType<typeof createDevelopmentGithub>} DevelopmentGithub */
