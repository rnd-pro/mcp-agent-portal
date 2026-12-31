// Whether commits that Git here believes to be on a remote are still there. The remote-tracking branches may be old, so the
// remote is asked once per look. No branch moves and nobody is asked for a password.
import { plainGit } from '../git-command.js';
import { QUIET_ENV } from '../newest-base.js';
import { runProcessWithWatchdog } from '../ops/process.js';

const ANSWER_MS = 20_000;

async function askHeads(dir, remote) {
  // GIT_SSH_COMMAND of the user wins over the setting by itself.
  let hasOwnSsh = process.env.GIT_SSH || (await plainGit(['config', '--get', 'core.sshCommand'], dir)).ok;
  let { stdout } = await runProcessWithWatchdog('git', [
    '-c', 'core.askPass=', ...(hasOwnSsh ? [] : ['-c', 'core.sshCommand=ssh -o BatchMode=yes']), 'ls-remote', '--heads', '--', remote,
  ], {
    cwd: dir,
    env: {
      ...process.env,
      ...QUIET_ENV,
    },
    silent: true,
    collect: true,
    timeoutMs: ANSWER_MS,
    inactivityMs: ANSWER_MS,
    label: 'git ls-remote',
  });
  return new Map([...stdout.matchAll(/^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/gm)].map(([, sha, name]) => [name, sha]));
}

async function lines(args, dir) {
  let result = await plainGit(args, dir, {
    timeout: 30_000,
    keepShallow: true,
  });
  if (!result.ok) throw new Error(`git ${args[0]} failed`);
  return result.stdout.split('\n').filter(Boolean);
}

async function contains(dir, sha, part) {
  let isKnown = (await plainGit(['cat-file', '-e', `${sha}^{commit}`], dir)).ok;
  // The branch went on since the last fetch. Its name is what can be confirmed without a download.
  if (!isKnown) return true;
  return (await plainGit(['merge-base', '--is-ancestor', part, sha], dir, {
    keepShallow: true,
  })).ok;
}

/**
 * @returns {(tip: { dir: string, sha: string, branch: string|null }) => Promise<{ branch: string|null, problem: string|null }>}
 *   the branch of the remote that holds the commit, or why that is not proven; every remote is asked once
 */
export function createRemoteCheck() {
  /** @type {Map<string, Promise<Map<string, string>>>} */
  let answers = new Map();

  async function headsOf(dir, remote) {
    let [url] = await lines(['remote', 'get-url', remote], dir);
    if (!answers.has(url)) answers.set(url, askHeads(dir, remote));
    return answers.get(url);
  }

  return async ({ dir, sha, branch }) => {
    let remotes = (await lines(['remote'], dir)).sort((left, right) => Number(right === 'origin') - Number(left === 'origin') || right.length - left.length);
    let refs = await lines(['for-each-ref', '--contains', sha, '--format=%(if)%(symref)%(then)%(else)%(refname:lstrip=2)%(end)', 'refs/remotes'], dir);
    let remote = remotes.find(name => refs.some(ref => ref.startsWith(`${name}/`)));
    if (!remote) {
      return {
        branch: null,
        problem: `commit ${sha.slice(0, 12)} is on no remote`,
      };
    }
    let heads;
    try {
      heads = await headsOf(dir, remote);
    } catch {
      return {
        branch: null,
        problem: 'the remote cannot be reached to confirm the push; the next look tries again',
      };
    }
    let rank = name => (name === branch ? 0 : branch && name.startsWith(`${branch}-`) ? 1 : 2);
    let names = refs.filter(ref => ref.startsWith(`${remote}/`)).map(ref => ref.slice(remote.length + 1))
      .sort((left, right) => rank(left) - rank(right));
    for (let name of names) {
      if (heads.has(name) && await contains(dir, heads.get(name), sha)) {
        return {
          branch: name,
          problem: null,
        };
      }
    }
    return {
      branch: null,
      problem: `no branch of the remote holds commit ${sha.slice(0, 12)} any more`,
    };
  };
}
