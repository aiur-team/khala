import { beforeEach, expect, it } from 'vitest';
import { createGitHub } from './github';

const HEAD = 'a'.repeat(40), MAIN = 'b'.repeat(40), MERGE = 'c'.repeat(40);
let world: { files: { filename: string; previous_filename?: string }[]; checks: Record<string, string | null>; head: string; main: string; parent: string; pull: string; runs: { databaseId: number; headSha: string; status: string; conclusion: string }[]; deployedFrom: string };
let calls: string[];
const run = async (_command: string, args: readonly string[]): Promise<string> => {
  const call = args.join(' ');
  calls.push(call);
  const json = (value: unknown) => JSON.stringify(value);
  if (call.includes('/branches/main')) return json({ commit: { sha: world.main } });
  if (call.includes('/branches/')) return json({ commit: { sha: world.head } });
  if (call.includes('/check-runs')) { const runs = Object.entries(world.checks).map(([name, conclusion]) => ({ name, status: conclusion === null ? 'in_progress' : 'completed', conclusion })); return json({ total_count: runs.length, check_runs: runs }); }
  if (call.includes('/compare/main...')) return json({ ahead_by: 1, commits: [], files: world.files.map(file => ({ additions: 2, deletions: 1, ...file })) });
  if (call.includes('/compare/')) return json({ ahead_by: 1, commits: [{ sha: 'x', commit: { message: 'Other change (#9)\n\nmore' } }] });
  if (call.includes('/pulls/')) return json({ state: world.pull, merged: world.pull === 'closed', merge_commit_sha: MERGE, base: { ref: 'main' }, head: { sha: world.head, repo: { full_name: 'o/r' } } });
  if (call.endsWith(`/commits/${MERGE}`)) return json({ parents: [{ sha: world.parent }] });
  if (call.includes('/issues/')) return json({ title: 'Blank page', body: '', state: 'open' });
  if (call.startsWith('run list')) return json(call.includes('--status success') ? [{ headSha: 'd' }] : world.runs.slice(0, 1));
  if (call.startsWith('pr create')) return 'https://github.com/o/r/pull/12';
  if (call.startsWith('pr merge')) { world.pull = 'closed'; world.main = world.main === MAIN ? MERGE : world.main; return ''; }
  if (call.startsWith('workflow run')) { world.runs.unshift({ databaseId: 2, headSha: world.deployedFrom, status: 'completed', conclusion: 'success' }); return ''; }
  return '';
};
const github = createGitHub('o/r', run, async () => {});
beforeEach(() => {
  calls = [];
  world = { files: [{ filename: 'apps/web/src/features/timeline/timeline.css' }], checks: { validate: 'success', 'deletion-guard': 'success', extra: 'skipped' }, head: HEAD, main: MAIN, parent: MAIN, pull: 'open',
    runs: [{ databaseId: 1, headSha: 'd', status: 'completed', conclusion: 'success' }], deployedFrom: MERGE };
});

it('reports what would ship, from GitHub alone', async () => {
  expect(await github.ship(12)).toEqual({ head: HEAD, main: MAIN, checks: 'passed', byHand: [], files: 1, additions: 2, deletions: 1, alsoShips: ['Other change (#9)'] });
});

it.each([
  ['a failed check', { validate: 'success', 'deletion-guard': 'success', extra: 'failure' }, 'failed'],
  ['a running check', { validate: 'success', 'deletion-guard': 'success', extra: null }, 'pending'],
  ['a missing required check', { validate: 'success' }, 'pending'],
  ['a skipped required check', { validate: 'skipped', 'deletion-guard': 'success' }, 'pending'],
])('does not pass %s', async (_name, checks, expected) => {
  world.checks = checks;
  expect((await github.ship(12)).checks).toBe(expected);
});

it('opens no pull request for a branch that touches protected files, by new or old name', async () => {
  for (const file of [{ filename: '.github/workflows/ci.yml' }, { filename: 'apps/web/src/note.ts', previous_filename: 'packages/agent/src/debug/jobs.ts' }]) {
    world.files = [{ filename: 'README.md' }, file];
    expect(await github.openPull('debug-7', 7, 'report')).toEqual({ byHand: [Object.values(file).at(-1)] });
  }
  world.files = Array.from({ length: 300 }, (_, index) => ({ filename: `docs/${index}.md` }));
  expect(await github.openPull('debug-7', 7, 'report')).toHaveProperty('byHand');
  world.files = [];
  await expect(github.openPull('debug-7', 7, 'report')).rejects.toThrow('empty_branch');
  expect(calls.some(call => call.startsWith('pr create'))).toBe(false);
});

it('opens a pull request for an ordinary branch', async () => {
  expect(await github.openPull('debug-7', 7, 'report')).toMatchObject({ pull: { number: 12 } });
});

it('merges the approved commit only, then deploys it', async () => {
  expect(await github.mergeAndDeploy(12, HEAD, MAIN)).toBe('deployed');
  expect(calls.find(call => call.startsWith('pr merge'))).toBe(`pr merge 12 -R o/r --squash --match-head-commit ${HEAD}`);
});

it('does not deploy when main moved, before or while the deploy starts', async () => {
  world.main = 'e'.repeat(40);
  expect(await github.mergeAndDeploy(12, HEAD, MAIN)).toBe('main_moved');
  expect(calls.some(call => call.startsWith('workflow run'))).toBe(false);
  Object.assign(world, { main: MAIN, pull: 'open', parent: 'e'.repeat(40) });
  expect(await github.mergeAndDeploy(12, HEAD, MAIN)).toBe('main_moved');
  expect(calls.some(call => call.startsWith('workflow run'))).toBe(false);
  Object.assign(world, { main: MAIN, pull: 'open', parent: MAIN, deployedFrom: 'e'.repeat(40) });
  expect(await github.mergeAndDeploy(12, HEAD, MAIN)).toBe('main_moved');
  expect(calls).toContain('run cancel 2 -R o/r');
});
