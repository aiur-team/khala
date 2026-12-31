import { expect, it } from 'vitest';
import { encodeChannelEvent } from '@khala/contracts/m1/channel-event';
import { addressed, approvalText, createHourlyLimit, isKhalaOwner, isPinged, protectedPaths, readTriage, withoutMentions } from './policy';

it('trusts only the owner’s own account, never an agent', () => {
  const owner = '@khala_b3duZXI:hs.test';
  expect(isKhalaOwner(owner, [owner])).toBe(true);
  for (const other of ['@khala_b3duZXI:evil.test', '@khala_B3duZXI:hs.test', '@agent-4c102969-abc123:hs.test', '@owner:hs.test']) expect(isKhalaOwner(other, [owner])).toBe(false);
  expect(isKhalaOwner('@agent-4c102969-abc123:hs.test', ['@agent-4c102969-abc123:hs.test'])).toBe(false);
  expect(isKhalaOwner(owner, [])).toBe(false);
});

it('leaves sensitive files to the owner', () => {
  const byHand = ['.github/workflows/ci.yml', 'infra/local/stack.mjs', 'scripts/netlify-credits.mjs', 'netlify.toml', 'package.json', 'apps/web/package.json', 'pnpm-lock.yaml', '.npmrc', 'apps/web/vite.config.ts',
    'packages/agent/src/debug/jobs.ts', 'apps/control/src/auth/csrf.ts', 'apps/control/src/invitations/admit.ts', 'apps/control/src/agent-join/debug-grant.ts', 'apps/web/src/composition/human/matrix-browser.ts',
    'packages/agent/src/matrix/crypto-store.ts', 'packages/agent/src/client-impl.ts', 'packages/contracts/src/messaging/identity.ts', 'packages/agent/src/mcp/oauth/store.ts',
    'apps/control/src/runtime/handler.ts', 'packages/agent/claude-plugin/khala/skills/khala/SKILL.md', 'apps/web/src/landing/public/AGENTS.md', 'apps/web/src/composition/human/channel-links.ts', 'apps/web/src/composition/human/account-keys.ts'];
  expect(protectedPaths(byHand)).toEqual(byHand);
  expect(protectedPaths(['apps/web/src/features/timeline/TimelineScreen.tsx', 'apps/web/src/ui/khala/list.css', 'docs/user-guide.md', 'packages/agent/src/mode.ts'])).toEqual([]);
});

it('shows the owner all of what they approve', () => {
  expect(approvalText('Fix\r\nthis\u202e \u200bnow\u0007\tok')).toBe('Fix\nthis now\tok');
  for (const char of ['é', '"', '\n', '😀', 'a']) {
    const long = approvalText(char.repeat(5_000));
    expect(long.endsWith('…')).toBe(true);
    expect(encodeChannelEvent({ kind: 'approval_request', summary: 'S'.repeat(200), url: `https://github.com/o/r/issues/${'9'.repeat(10)}`, data: { to: `@khala_${'a'.repeat(100)}:hs.test`, detail: long, about: `$${'b'.repeat(43)}` } })).toMatchObject({ ok: true });
  }
});

it('answers only a direct @name', () => {
  const said = (body: string, kind: 'message' | 'event' = 'message') => isPinged({ kind, body }, 'Khala-Debug');
  expect(said('hey @khala-debug, the page is blank')).toBe(true);
  expect(said('Broken again. @Khala-Debug.')).toBe(true);
  for (const quiet of ['Khala-Debug is here', '@agents look', '@channel look', '@Khala-Debug-2 look', 'me@Khala-Debug', '@Khala-Debugger']) expect(said(quiet)).toBe(false);
  expect(said('@Khala-Debug joined', 'event')).toBe(false);
});

it('mentions whoever asked once, and never a whole group', () => {
  expect(addressed('Which browser?', 'Ada’s Codex')).toBe('@Ada’s Codex Which browser?');
  expect(addressed('Thanks @scout, which browser?', 'Scout')).toBe('Thanks @scout, which browser?');
  for (const name of ['channel', 'Agents', 'humans', 'agents now', 'x @agents']) expect(addressed('Which browser?', name)).toBe('Which browser?');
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
