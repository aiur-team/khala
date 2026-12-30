import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { createHourlyLimit, isKhalaOwner, isPinged, readTriage, withoutMentions } from './policy';

const human = (ownerId: string, server = 'hs.test') =>
  `@khala_${Buffer.from(ownerId).toString('base64url').replace(/[A-Z]/gu, letter => `=${letter.toLowerCase()}`)}:${server}`;
const agent = (ownerId: string, server = 'hs.test') => `@agent-${createHash('sha256').update(ownerId).digest('hex').slice(0, 8)}-abc123:${server}`;

it('trusts only the owner’s account and their own agents', () => {
  const owners = [human('owner_Kevin')];
  expect(isKhalaOwner(human('owner_Kevin'), owners)).toBe(true);
  expect(isKhalaOwner(agent('owner_Kevin'), owners)).toBe(true);
  for (const other of [human('owner_kevin'), agent('owner_other'), agent('owner_Kevin', 'evil.test'), '@owner_Kevin:hs.test', `${agent('owner_Kevin')}x@y`.replace(':', '-')])
    expect(isKhalaOwner(other, owners)).toBe(false);
  expect(isKhalaOwner(human('owner_Kevin'), [])).toBe(false);
});

it('answers only a direct @name', () => {
  const said = (body: string, kind: 'message' | 'event' = 'message') => isPinged({ kind, body }, 'Khala-Debug');
  expect(said('hey @khala-debug, the page is blank')).toBe(true);
  expect(said('Broken again. @Khala-Debug.')).toBe(true);
  for (const quiet of ['Khala-Debug is here', '@agents look', '@channel look', '@Khala-Debug-2 look', 'me@Khala-Debug', '@Khala-Debugger']) expect(said(quiet)).toBe(false);
  expect(said('@Khala-Debug joined', 'event')).toBe(false);
});

it('limits runs per channel and hour', () => {
  let now = 0;
  const allow = createHourlyLimit(2, () => now);
  expect([allow('a'), allow('a'), allow('a'), allow('b')]).toEqual([true, true, false, true]);
  now = 60 * 60_000;
  expect(allow('a')).toBe(true);
});

it('refuses a triage it cannot act on, and defuses GitHub mentions', () => {
  const bug = { kind: 'bug', title: 'T', body: 'B', reply: 'R', issue: null };
  expect(readTriage(bug)).toEqual(bug);
  for (const bad of [null, { ...bug, kind: 'run' }, { ...bug, title: ' ' }, { ...bug, kind: 'fix' }, { ...bug, issue: -1 }]) expect(() => readTriage(bad)).toThrow('bad_triage');
  expect(withoutMentions('ask @someone')).toBe('ask @\u200bsomeone');
});
