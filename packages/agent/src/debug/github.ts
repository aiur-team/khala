// What the service itself checks and does on GitHub. Nothing here trusts what a model says about its own work.
import { protectedPaths } from './policy';

export type Run = (command: string, args: readonly string[], options?: { input?: string }) => Promise<string>;
type Compare = { status: string; ahead_by: number; commits: { sha: string; commit: { message: string } }[]; files?: { filename: string; previous_filename?: string; additions: number; deletions: number }[] };
export type Pull = Readonly<{ number: number; url: string; title: string }>;
export type ShipState = Readonly<{ head: string; main: string; checks: 'passed' | 'pending' | 'failed'; byHand: readonly string[]; files: number; additions: number; deletions: number; alsoShips: readonly string[] }>;
/** Branch protection requires these two; everything else on the commit must also be finished and not failed. */
const REQUIRED_CHECKS = ['validate', 'deletion-guard'];
const WORKFLOW = 'deploy-prod.yml';
/** GitHub lists at most this many files in a comparison; a longer change cannot be checked. */
const MAX_FILES = 300;
const firstLine = (text: string) => text.split('\n')[0]!;

export function createGitHub(repo: string, run: Run, wait: (ms: number) => Promise<void> = ms => new Promise(resolve => { setTimeout(resolve, ms); })) {
  const api = async <T>(route: string): Promise<T> => JSON.parse(await run('gh', ['api', `repos/${repo}/${route}`])) as T;
  const mainHead = async () => (await api<{ commit: { sha: string } }>('branches/main')).commit.sha;
  async function changes(head: string) {
    const compare = await api<Compare>(`compare/main...${encodeURIComponent(head)}`);
    const files = compare.files ?? [];
    const names = files.flatMap(file => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]);
    return { ahead: compare.ahead_by, count: files.length, additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      byHand: files.length >= MAX_FILES ? [`more than ${MAX_FILES - 1} files`] : protectedPaths(names) };
  }
  async function checks(sha: string): Promise<ShipState['checks']> {
    const { total_count: total, check_runs: runs } = await api<{ total_count: number; check_runs: { name: string; status: string; conclusion: string | null }[] }>(`commits/${sha}/check-runs?per_page=100`);
    if (total > runs.length || runs.some(item => item.status === 'completed' && !['success', 'skipped', 'neutral'].includes(item.conclusion ?? ''))) return 'failed';
    return runs.every(item => item.status === 'completed') && REQUIRED_CHECKS.every(name => runs.some(item => item.name === name && item.conclusion === 'success')) ? 'passed' : 'pending';
  }
  async function ship(pr: number): Promise<ShipState> {
    const pull = await api<{ state: string; head: { sha: string; repo: { full_name: string } | null }; base: { ref: string } }>(`pulls/${pr}`);
    if (pull.state !== 'open' || pull.base.ref !== 'main' || pull.head.repo?.full_name !== repo) throw new Error('pull_not_open');
    const deployed = (JSON.parse(await run('gh', ['run', 'list', '-R', repo, '--workflow', WORKFLOW, '--status', 'success', '--limit', '1', '--json', 'headSha'])) as { headSha: string }[])[0]?.headSha;
    const [main, change, state] = await Promise.all([mainHead(), changes(pull.head.sha), checks(pull.head.sha)]);
    const waiting = deployed ? (await api<Compare>(`compare/${deployed}...${main}`)).commits.map(item => firstLine(item.commit.message)) : ['everything on main (the last deploy is unknown)'];
    return { head: pull.head.sha, main, checks: state, byHand: change.byHand, files: change.count, additions: change.additions, deletions: change.deletions, alsoShips: waiting };
  }
  return {
    issue: (number: number) => api<{ title: string; body: string | null; state: string }>(`issues/${number}`),
    ship,
    /** Checks the pushed branch before a pull request exists: opening one with a changed workflow would already run it. */
    async openPull(branch: string, issue: number, report: string): Promise<{ pull: Pull } | { byHand: readonly string[] }> {
      const { sha } = (await api<{ commit: { sha: string } }>(`branches/${encodeURIComponent(branch)}`)).commit;
      const change = await changes(sha);
      if (change.ahead === 0 || change.count === 0) throw new Error('empty_branch');
      if (change.byHand.length) return { byHand: change.byHand };
      const { title } = await api<{ title: string }>(`issues/${issue}`);
      const url = await run('gh', ['pr', 'create', '-R', repo, '--base', 'main', '--head', branch, '--title', `Fix #${issue}: ${title}`.slice(0, 200), '--body-file', '-'],
        { input: `Fixes #${issue}\n\nWritten by a Codex Cloud instance from a brief Khala's owner approved. Its own report:\n\n${report}` });
      return { pull: { number: Number(/\/pull\/(\d+)$/u.exec(url)?.[1]), url, title } };
    },
    async waitForChecks(pr: number, timeoutMs = 60 * 60_000): Promise<ShipState> {
      for (let waited = 0; ; waited += 30_000) {
        const state = await ship(pr);
        if (state.checks !== 'pending' || waited >= timeoutMs) return state;
        await wait(30_000);
      }
    },
    /** Merges exactly `head`, then deploys, unless anything but that landed on `main` since the owner approved. */
    async mergeAndDeploy(pr: number, head: string, main: string, maxDeploys?: number): Promise<'deployed' | 'deploy_failed' | 'main_moved'> {
      await run('gh', ['pr', 'merge', String(pr), '-R', repo, '--squash', '--match-head-commit', head]);
      const { merged, merge_commit_sha: merge } = await api<{ merged: boolean; merge_commit_sha: string }>(`pulls/${pr}`);
      if (!merged) throw new Error('not_merged');
      const latest = async () => (JSON.parse(await run('gh', ['run', 'list', '-R', repo, '--workflow', WORKFLOW, '--limit', '1', '--json', 'databaseId,headSha,status,conclusion'])) as
        { databaseId: number; headSha: string; status: string; conclusion: string }[])[0];
      const before = (await latest())?.databaseId;
      const { parents } = await api<{ parents: { sha: string }[] }>(`commits/${merge}`);
      if (parents.length !== 1 || parents[0]!.sha !== main || await mainHead() !== merge) return 'main_moved';
      await run('gh', ['workflow', 'run', WORKFLOW, '-R', repo, '--ref', 'main', '-f', 'confirm=DEPLOY', ...(maxDeploys ? ['-f', `max_deploys=${maxDeploys}`] : [])]);
      for (let waited = 0; waited < 40 * 60_000; waited += 15_000) {
        await wait(15_000);
        const current = await latest();
        if (!current || current.databaseId === before) continue;
        // main can move between the check above and the start of the run.
        if (current.headSha !== merge) { await run('gh', ['run', 'cancel', String(current.databaseId), '-R', repo]); return 'main_moved'; }
        if (current.status === 'completed') return current.conclusion === 'success' ? 'deployed' : 'deploy_failed';
      }
      return 'deploy_failed';
    },
  };
}
