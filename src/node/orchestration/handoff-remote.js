// Whether commits that Git here believes to be on a remote are still there. The remote-tracking branches may be old, so the
// remote is asked before every release. Only objects are fetched: no branch moves and nobody is asked for a password.
import { branchesOf, contains, fetchUnknown } from '../branch-push/remote-branch.js';
import { plainGit } from '../git-command.js';

const READ_MS = 20_000;

async function lines(args, dir) {
  let result = await plainGit(args, dir, {
    timeout: 30_000,
    keepShallow: true,
  });
  if (!result.ok) throw new Error(`git ${args[0]} failed`);
  return result.stdout.split('\n').filter(Boolean);
}

async function wayTo(dir, remote) {
  let [url] = await lines(['remote', 'get-url', remote], dir);
  let hasOwnSsh = process.env.GIT_SSH || (await plainGit(['config', '--get', 'core.sshCommand'], dir)).ok;
  return {
    url,
    ssh: hasOwnSsh ? null : 'ssh -o BatchMode=yes',
    pins: [],
    readMs: READ_MS,
  };
}

/**
 * @param {object} deps
 * @param {() => number} deps.now
 * @param {number} deps.keptMs how long a remote that gave no answer is not asked again, for any task
 * @returns {() => (tip: { dir: string, sha: string, branch: string|null }) => Promise<{ branch?: string, problem?: string }>}
 *   starts the check of one release; it gives the branch of the remote that holds a commit, or why that is not proven
 */
export function createRemoteChecks({ now, keptMs }) {
  /** @type {Map<string, number>} */
  let silentSince = new Map();

  return () => {
    /** @type {Map<string, ReturnType<typeof branchesOf>>} */
    let answers = new Map();

    async function ask(url, request) {
      if (now() - (silentSince.get(url) ?? -Infinity) < keptMs) throw new Error('no answer a moment ago');
      try {
        return await request();
      } catch (error) {
        silentSince.set(url, now());
        throw error;
      }
    }

    return async ({ dir, sha, branch }) => {
      let remotes = await lines(['remote'], dir);
      let refs = await lines(['for-each-ref', '--contains', sha, '--format=%(refname:lstrip=2)', 'refs/remotes'], dir);
      let remote = ['origin', ...remotes].find(name => remotes.includes(name) && refs.some(ref => ref.startsWith(`${name}/`)));
      if (!remote) return { problem: `commit ${sha.slice(0, 12)} is on no remote` };
      let way = await wayTo(dir, remote);
      try {
        if (!answers.has(way.url)) answers.set(way.url, ask(way.url, () => branchesOf(dir, way)));
        let { heads, main } = await answers.get(way.url);
        let tracked = refs.filter(ref => ref.startsWith(`${remote}/`)).map(ref => ref.slice(remote.length + 1));
        let same = [...heads.keys()].filter(name => heads.get(name) === sha);
        let names = [...new Set([branch, main, ...tracked, ...same])].filter(name => heads.has(name));
        await ask(way.url, () => fetchUnknown(dir, way, heads, names));
        for (let name of names) if (await contains(dir, heads.get(name), sha)) return { branch: name };
      } catch {
        return { problem: 'the remote gave no answer, so the push cannot be confirmed; a later look asks again' };
      }
      return { problem: `no branch of the remote holds commit ${sha.slice(0, 12)}` };
    };
  };
}
