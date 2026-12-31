// The owner gate. A job is something only Khala's owner may start: a fix, or a merge and deploy. It is posted as an
// approval request, and runs at most once, when the owner's own account has approved exactly the text it was posted with.
import type { Approval } from '@khala/contracts/m1/channel-event';
import { readJson, writeJsonAtomic } from '../state';
import { isKhalaOwner } from './policy';

export const JOB_TTL_MS = 7 * 24 * 60 * 60_000;
export type JobWork =
  | Readonly<{ kind: 'fix'; issue: number; brief: string }>
  | Readonly<{ kind: 'ship'; issue: number; pr: number; head: string; main: string }>;
export type Job = JobWork & Readonly<{
  /** Event ID of the request, and the channel it is in. */
  request: string; room: string;
  /** The owner's Matrix user ID, and the exact text they were shown. */
  to: string; detail: string;
  /** The channel the report came from, which gets the results. */
  origin: string;
  askedAt: number; state: 'asked' | 'running';
}>;

export function openJobs(file: string, owners: readonly string[], now: () => number = Date.now) {
  let tail: Promise<unknown> = Promise.resolve();
  const load = async () => ((await readJson<{ jobs?: Job[] }>(file))?.jobs ?? []).filter(job => job.state === 'running' || now() - job.askedAt < JOB_TTL_MS);
  /** One change at a time, on disk before it counts: two answers, or a crash, can never run a job twice. */
  const edit = <T>(change: (jobs: Job[]) => readonly [Job[], T]): Promise<T> => {
    const done = tail.then(async () => {
      const [jobs, result] = change(await load());
      await writeJsonAtomic(file, { jobs });
      return result;
    });
    tail = done.catch(() => undefined);
    return done;
  };
  return {
    list: () => tail.then(load),
    add: (job: Job) => edit(jobs => [[...jobs, job], undefined]),
    finish: (request: string) => edit(jobs => [jobs.filter(job => job.request !== request), undefined]),
    /** The job this answer decides, now running if approved. Null for an answer that does not count. */
    settle: (approval: Approval): Promise<{ job: Job; approved: boolean } | null> => edit(jobs => {
      const job = jobs.find(item => item.request === approval.request && item.state === 'asked');
      // Owners are humans only, and the list may have changed since the request was posted.
      if (!job || !approval.decision || approval.to !== job.to || !isKhalaOwner(job.to, owners) || approval.detail !== job.detail) return [jobs, null];
      const approved = approval.decision.value === 'approved';
      return [approved ? jobs.map(item => item === job ? { ...job, state: 'running' as const } : item) : jobs.filter(item => item !== job), { job, approved }];
    }),
  };
}
export type Jobs = ReturnType<typeof openJobs>;
