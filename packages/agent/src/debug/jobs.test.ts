import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { foldApprovals, type ApprovalEvent } from '@khala/contracts/m1/channel-event';
import { JOB_TTL_MS, openJobs, type Job } from './jobs';

const owner = '@khala_b3duZXI:hs.test', agentOfOwner = '@agent-4c1029697ee3:hs.test', stranger = '@khala_c3RyYW5nZXI:hs.test', debug = '@agent-0a0a0a0a-abc123:hs.test';
const job = { kind: 'fix', issue: 7, brief: 'Page goes blank', request: '$ask', room: '!r', to: owner, detail: 'Page goes blank', origin: '!r', askedAt: 1_000, state: 'asked' } as const satisfies Job;
const event = (eventId: string, sender: string, kind: string, data: Record<string, string>): ApprovalEvent => ({ eventId, sender, at: '2026-12-31T00:00:00Z', content: { kind, data, summary: 'Start?' } });
const ask = (over: Record<string, string> = {}) => event('$ask', debug, 'approval_request', { to: owner, detail: job.detail, about: '', ...over });
const says = (sender: string, decision = 'approved', id = `$${sender}${decision}`) => event(id, sender, 'approval', { request: '$ask', decision });
/** What the client hands the service for this channel history: only `to`'s first answer becomes a decision. */
const approval = (...events: ApprovalEvent[]) => foldApprovals([ask(), ...events])[0]!;

let dir: string, now: number;
const open = (owners: string[] = [owner]) => openJobs(path.join(dir, 'jobs.json'), owners, () => now);
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-jobs-')); now = 2_000; await open().add(job); });
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

it('starts once, when the owner approves', async () => {
  const jobs = open();
  const yes = approval(says(owner));
  const [first, second] = await Promise.all([jobs.settle(yes), jobs.settle(yes)]);
  expect(first).toMatchObject({ approved: true, job: { request: '$ask', issue: 7 } });
  expect(second).toBeNull();
  await jobs.finish('$ask');
  expect(await jobs.settle(yes)).toBeNull();
  expect(await jobs.list()).toEqual([]);
});

it.each([
  ['no answer yet', approval()],
  ['a stranger', approval(says(stranger))],
  ['the owner’s own agent', approval(says(agentOfOwner))],
  ['someone who took the owner’s name', approval(says('@khala_b3duZXI:evil.test'))],
  ['the debug agent itself', approval(says(debug))],
  ['a request that names someone else as approver', foldApprovals([ask({ to: stranger }), says(stranger)])[0]!],
  ['a request with other text', foldApprovals([ask({ detail: 'Delete everything' }), says(owner)])[0]!],
  ['a request this service never made', { ...approval(says(owner)), request: '$other' }],
])('ignores %s', async (_name, answer) => {
  expect(await open().settle(answer)).toBeNull();
  expect(await open().list()).toEqual([job]);
});

it('counts only the first answer, and forgets a refused job', async () => {
  expect(await open().settle(approval(says(owner, 'denied'), says(owner)))).toMatchObject({ approved: false });
  expect(await open().settle(approval(says(owner)))).toBeNull();
});

it('expires, and stops trusting someone who is no longer an owner', async () => {
  expect(await open([]).settle(approval(says(owner)))).toBeNull();
  // An agent does not count even if someone puts it on the list.
  expect(await open([agentOfOwner]).settle(foldApprovals([ask({ to: agentOfOwner }), says(agentOfOwner)])[0]!)).toBeNull();
  now = job.askedAt + JOB_TTL_MS;
  expect(await open().settle(approval(says(owner)))).toBeNull();
  expect(await open().list()).toEqual([]);
});

it('survives a restart, before and after the approval', async () => {
  expect(await open().settle(approval(says(owner)))).toMatchObject({ approved: true });
  now += 2 * JOB_TTL_MS;
  expect(await open().list()).toEqual([{ ...job, state: 'running' }]);
  expect(await open().settle(approval(says(owner)))).toBeNull();
});
