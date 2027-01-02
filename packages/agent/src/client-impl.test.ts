import ready from '../../contracts/fixtures/aiur-events/pr-ready-for-review.json';
import { createKhalaTools } from './mcp/tools';
import { createHash } from 'node:crypto';
import { encodeChannelEvent } from '@khala/contracts/m1/channel-event';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { StartSession } from './transport';
import type { InboxEntry } from '@khala/contracts/m1/inbox';
import type { requestJoin, pollJoin, reportReady, reportFailed, checkHomeserver } from './join';
import type { AgentCredentials } from '@khala/contracts/m1/agent-join';
import type { KhalaAgentClient } from './client';
import { KhalaClientError } from './client';
import { createKhalaAgentClient } from './client-impl';
import { migrateLegacy } from './channels';
import type { AgentMatrixSession, SessionModeCommand, SessionMessage } from './matrix/session';
import { appendInbox, unread, unwoken } from './inbox';
import { deliverCore } from './harness/deliver-core';
import { adapterFor } from './harness';
import { readListeningMode } from './mode';
import { type SessionFiles, channelFiles, filesForDir, readJoinFile, writeJoinFile, joinFilePath, stateKey, ensureStateDir, readStateFile, resolveStateDir, writeStateFile } from './state';
import { toInboxEntry } from './sender';
import { deliver } from '../hooks/deliver';

vi.mock('node:fs/promises', { spy: true });
vi.mock('./channels', { spy: true });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const credentials: AgentCredentials = { homeserver: 'https://matrix.example', userId: '@agent-123-456:s', accessToken: 'SECRET', deviceId: 'd', roomId: '!r:s' };
const link = 'https://khala.example/join/abcdefgh';
const created = { origin: 'https://khala.example', joinId: 'j', pollSecret: 'POLL', confirmUrl: 'https://khala.example/agent/confirm', expiresAt: '2026-10-03T00:00:00Z' };
const now = () => new Date('2026-10-02T00:00:00Z');
const message = (eventId: string, sender = '@khala_abc:s'): SessionMessage => ({ eventId, sender, roomId: credentials.roomId, ts: now().getTime(), type: 'm.room.message', body: eventId, content: {} });
let root: string;
let dir: string;
let client: KhalaAgentClient;
let poll: ReturnType<typeof deferred<AgentCredentials>>;
let handler: ((message: SessionMessage) => void) | undefined;
let modeHandler: ((command: SessionModeCommand) => void) | undefined;
let session: AgentMatrixSession;
let joinApi: { requestJoin: Mock<typeof requestJoin>; pollJoin: Mock<typeof pollJoin>; reportReady: Mock<typeof reportReady>; reportFailed: Mock<typeof reportFailed>; checkHomeserver: Mock<typeof checkHomeserver> };
let waker: Mock<(entry: InboxEntry) => void>;
let startSession: Mock<StartSession>;
const channelDir = () => channelFiles(filesForDir(dir), credentials.roomId).dir;
const statusFile = () => readStateFile<Record<string, unknown>>(dir, 'status.json');
async function connected() {
  await client.join(link, 'Codex');
  poll.resolve(credentials);
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'), 5_000);
}
async function entries() {
  await client.status();
  try { return (await fs.readFile(path.join(channelDir(), 'inbox.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
  catch { return []; }
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-client-849-'));
  dir = resolveStateDir('codex', 'test', { XDG_STATE_HOME: root });
  poll = deferred<AgentCredentials>();
  handler = undefined;
  modeHandler = undefined;
  session = {
    userId: credentials.userId,
    inviter: vi.fn(() => '@owner:s'),
    onListeningModeCommand: vi.fn(callback => { modeHandler = callback; return () => { modeHandler = undefined; }; }),
    publishListeningMode: vi.fn(async () => {}),
    onMessage: vi.fn(callback => { handler = callback; return () => { handler = undefined; }; }),
    waitForInvite: vi.fn(async () => {}), join: vi.fn(async () => {}),
    history: vi.fn(async () => ({ messages: [] })), send: vi.fn(async () => ({ eventId: '$sent' })),
    sendChannelEvent: vi.fn(async () => ({ eventId: '$event' })),
    roomName: vi.fn(() => 'Release room'), displayName: vi.fn(id => id === '@khala_abc:s' ? 'Maya' : undefined),
    stop: vi.fn(async () => {}),
  };
  joinApi = { requestJoin: vi.fn(async () => created), pollJoin: vi.fn(() => poll.promise), reportReady: vi.fn(async () => {}), reportFailed: vi.fn(async () => {}), checkHomeserver: vi.fn(async () => {}) };
  waker = vi.fn(); startSession = vi.fn(async () => session);
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now, startSession, joinApi, onInboxAppend: waker });
});
afterEach(async () => { await client.close(); await fs.rm(root, { recursive: true, force: true }); });
it('returns promptly, persists private join state and coalesces simultaneous requests', async () => {
  expect(await Promise.all([client.join(link, 'Codex'), client.join(link, 'Codex')])).toEqual([
    { state: 'awaiting_confirmation', confirmUrl: created.confirmUrl }, { state: 'awaiting_confirmation', confirmUrl: created.confirmUrl },
  ]);
  expect(joinApi.requestJoin).toHaveBeenCalledTimes(1);
  expect(await readJoinFile(filesForDir(dir), link)).toEqual({ joinId: 'j', pollSecret: 'POLL', confirmUrl: created.confirmUrl, expiresAt: created.expiresAt, link });
  expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
  expect((await fs.stat(joinFilePath(filesForDir(dir), stateKey(link)))).mode & 0o777).toBe(0o600);
  expect(await statusFile()).toEqual({ state: 'joining', updatedAt: now().toISOString() });
});
it('reports confirmed_syncing after the human confirms, until connected (Aiur #5)', async () => {
  const invite = deferred<void>();
  session.waitForInvite = vi.fn(() => invite.promise);
  await client.join(link, 'Codex');
  expect(await client.status()).not.toHaveProperty('detail');
  poll.resolve(credentials);
  await vi.waitFor(async () => expect(await client.status()).toMatchObject({ state: 'joining', detail: 'confirmed_syncing' }));
  invite.resolve();
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
  expect(await client.status()).not.toHaveProperty('detail');
});
it('runs the handshake in order and exposes a connected client', async () => {
  await connected();
  expect(await client.status()).toMatchObject({ state: 'connected', channelName: 'Release room', agentUserId: credentials.userId, unread: 0, listeningMode: 'sync' });
  const calls = [joinApi.pollJoin, startSession, session.onMessage, joinApi.reportReady, session.waitForInvite, session.join].map(fn => vi.mocked(fn).mock.invocationCallOrder[0]!);
  expect(calls).toEqual([...calls].sort((a, b) => a - b));
  expect(session.waitForInvite).toHaveBeenCalledWith(credentials.roomId, 120_000);
  expect(await readStateFile(channelDir(), 'session.json')).toEqual(credentials);
  expect((await fs.stat(path.join(channelDir(), 'session.json'))).mode & 0o777).toBe(0o600);
  expect(await readJoinFile(filesForDir(dir), link)).toBeNull();
  expect(await client.join(link, 'Other')).toEqual({ state: 'connected', channelName: 'Release room', channels: [credentials.roomId] });
  expect(joinApi.requestJoin).toHaveBeenCalledTimes(1);
  expect(session.stop).not.toHaveBeenCalled();
});
it('preserves the connected channel and backlog while another link is pending', async () => {
  await connected();
  handler!(message('$old'));
  await entries();
  const nextLink = 'https://khala.example/join/ijklmnop';
  poll = deferred<AgentCredentials>();
  await client.join(nextLink, 'Other');
  expect(session.stop).not.toHaveBeenCalled();
  expect(joinApi.pollJoin.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  handler!(message('$after'));
  expect((await entries()).map(entry => entry.eventId)).toEqual(['$old', '$after']);
  expect((await client.status()).state).toBe('connected');
  expect((await client.status()).channels).toEqual(expect.arrayContaining([
    expect.objectContaining({ channel: nextLink, link: nextLink, state: 'joining' }),
  ]));
  await expect(client.send('for pending B')).rejects.toMatchObject({ code: 'channel_required' });
  expect((await client.read(20)).channels).toEqual([expect.objectContaining({ channel: 'Release room', roomId: credentials.roomId })]);
  await expect(client.sendChannelEvent({ v: 1, kind: 'test', summary: 'B', body: 'B' })).rejects.toMatchObject({ code: 'channel_required' });
  expect(session.send).not.toHaveBeenCalled();
  expect(session.sendChannelEvent).not.toHaveBeenCalled();
  await client.send('explicit A', credentials.roomId);
  expect(session.send).toHaveBeenCalledWith(credentials.roomId, 'explicit A');
});
it('filters own sender, other rooms and events; dedups and appends in order with labels', async () => {
  await connected();
  handler!(message('$own', credentials.userId));
  handler!({ ...message('$other'), roomId: '!other:s' });
  handler!({ ...message('$event'), type: 'com.khala.event.v1' });
  handler!(message('$1')); handler!(message('$1')); handler!(message('$2', '@khala_xyz:s')); handler!(message('$3'));
  const inbox = await entries();
  expect(inbox.map(m => m.eventId)).toEqual(['$1', '$2', '$3']);
  expect(inbox.map(m => m.senderLabel)).toEqual(['Maya', 'khala_xyz', 'Maya']);
  expect(waker).toHaveBeenCalledTimes(3);
  expect((await client.status()).unread).toBe(3);
});
it('buffers messages racing join and contains callback errors', async () => {
  const joining = deferred<void>(); vi.mocked(session.join).mockReturnValue(joining.promise);
  waker.mockImplementation(() => { throw new Error('waker failed'); });
  await client.join(link, 'Codex'); poll.resolve(credentials);
  await vi.waitFor(() => expect(session.join).toHaveBeenCalled());
  handler!(message('$early')); expect(await entries()).toEqual([]);
  joining.resolve();
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
  expect((await entries()).map(m => m.eventId)).toEqual(['$early']);
});
it('reads earlier and own history without appending or waking; preserves pagination and labels', async () => {
  await connected();
  vi.mocked(session.history).mockResolvedValue({ messages: [message('$old'), message('$own', credentials.userId), { ...message('$event'), type: 'com.khala.event.v1' }], nextBefore: '$old' });
  const page = await client.read(2, '$before');
  expect(page.messages.map(m => m.eventId)).toEqual(['$old', '$own']);
  expect(page.messages[0]?.senderLabel).toBe('Maya'); expect(page.nextBefore).toBe('$old');
  expect(session.history).toHaveBeenCalledWith(credentials.roomId, 2, '$before');
  expect(await entries()).toEqual([]); expect(waker).not.toHaveBeenCalled();
  vi.mocked(session.history).mockResolvedValue({ messages: [] });
  expect(await client.read(2)).toEqual({ messages: [] });
});
it('reports member presence, own-message readers and marks the newest read message', async () => {
  await connected();
  const members = [{ name: 'Peer', presence: 'away' as const, since: '2026-10-22T11:00:00.000Z', reason: 'session ended' }];
  Object.assign(session, { members: vi.fn(() => members), seenBy: vi.fn((_room: string, id: string) => id === '$own' ? ['Peer'] : []),
    markRead: vi.fn(async () => {}) });
  vi.mocked(session.history).mockResolvedValue({ messages: [message('$own', credentials.userId), message('$unseen', credentials.userId), message('$theirs')] });
  const page = await client.read(3);
  expect(page.members).toEqual(members);
  expect(page.messages.map(m => (m as { seenBy?: string[] }).seenBy)).toEqual([['Peer'], undefined, undefined]);
  expect(session.seenBy).not.toHaveBeenCalledWith(credentials.roomId, '$theirs');
  expect(session.markRead).toHaveBeenCalledWith(credentials.roomId, '$theirs');
  expect((await client.status()).channels?.[0]?.members).toEqual(members);
  vi.mocked(session.markRead!).mockClear();
  await client.read(3, '$before');
  expect(session.markRead).not.toHaveBeenCalled();
});
it('sends a read receipt for what delivery hooks showed, once per cursor move, never for a nudge', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await connected();
    Object.assign(session, { markRead: vi.fn(async () => {}) });
    // A nudge-only delivery (Cursor Stop) moves the cursor without showing content.
    await fs.writeFile(path.join(channelDir(), 'cursor.json'), JSON.stringify({ lastDeliveredEventId: '$nudged', deliveredCount: 1 }));
    await vi.advanceTimersByTimeAsync(15_000);
    await client.status();
    expect(session.markRead).not.toHaveBeenCalled();
    await fs.writeFile(path.join(channelDir(), 'cursor.json'), JSON.stringify({ lastDeliveredEventId: '$delivered', deliveredCount: 2, shownEventId: '$delivered' }));
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(session.markRead).toHaveBeenCalledWith(credentials.roomId, '$delivered'));
    await vi.advanceTimersByTimeAsync(15_000);
    await client.status();
    expect(session.markRead).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
it('shows the agent typing from delivery while its turn is busy, and stops on send or turn end', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await connected();
    Object.assign(session, { markRead: vi.fn(async () => {}), setTyping: vi.fn(async () => {}) });
    const busy = (state: 'busy' | 'idle', at = now()) => fs.writeFile(path.join(dir, 'activity.json'), JSON.stringify({ state, updatedAt: at.toISOString() }));
    await busy('busy');
    await vi.advanceTimersByTimeAsync(15_000);
    await client.status();
    expect(session.setTyping).not.toHaveBeenCalled();
    await fs.writeFile(path.join(channelDir(), 'cursor.json'), JSON.stringify({ lastDeliveredEventId: '$d', deliveredCount: 1, shownEventId: '$d' }));
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(session.setTyping).toHaveBeenLastCalledWith(credentials.roomId, true));
    await client.send('done');
    expect(session.setTyping).toHaveBeenLastCalledWith(credentials.roomId, false);
    // A latest-page read of someone else's message starts it again; the Stop hook's idle ends it.
    vi.mocked(session.history).mockResolvedValue({ messages: [message('$theirs')] });
    await client.read(1);
    expect(session.setTyping).toHaveBeenLastCalledWith(credentials.roomId, true);
    // Idle from before it started is a wake still landing; idle after it is the turn's end.
    await busy('idle', new Date(now().getTime() - 1000));
    const before = vi.mocked(session.setTyping!).mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(session.setTyping).toHaveBeenCalledTimes(before + 1));
    expect(session.setTyping).toHaveBeenLastCalledWith(credentials.roomId, true);
    await busy('idle', new Date(now().getTime() + 1000));
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(session.setTyping).toHaveBeenLastCalledWith(credentials.roomId, false));
    const calls = vi.mocked(session.setTyping!).mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    await client.status();
    expect(session.setTyping).toHaveBeenCalledTimes(calls);
  } finally { vi.useRealTimers(); }
});
it('shows the agent away while a usage limit is recorded and online once it clears', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await connected();
    Object.assign(session, { setAway: vi.fn() });
    const marker = path.join(dir, 'usage-limit.json');
    await fs.writeFile(marker, JSON.stringify({ at: now().toISOString() }));
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(session.setAway).toHaveBeenLastCalledWith('usage limit'));
    await fs.rm(marker);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(session.setAway).toHaveBeenLastCalledWith(undefined));
  } finally { vi.useRealTimers(); }
});
it('guards read/send and recovers from sanitized send failures', async () => {
  await expect(client.send('x')).rejects.toMatchObject({ code: 'not_connected' });
  await expect(client.read(1)).rejects.toMatchObject({ code: 'not_connected' });
  await connected();
  vi.mocked(session.send).mockRejectedValueOnce(new Error('SECRET'));
  await expect(client.send('x')).rejects.toMatchObject({ code: 'send_failed', message: 'send_failed' });
  expect(await statusFile()).toEqual({ state: 'send_failed', detail: 'send_failed', heartbeatAt: now().toISOString(), owner: { pid: process.pid, startTime: expect.any(String) }, channelName: 'Release room', updatedAt: now().toISOString() });
  expect(await client.send('x')).toEqual({ eventId: '$sent' }); expect((await statusFile())?.state).toBe('connected');
});
it.each([new KhalaClientError('invalid_link'), new KhalaClientError('internal_error', 'rate_limited'), new Error('SECRET')])('sanitizes request failure %s', async error => {
  joinApi.requestJoin.mockRejectedValue(error);
  const expected = error instanceof KhalaClientError ? error : new KhalaClientError('internal_error');
  await expect(client.join(link, 'Codex')).rejects.toMatchObject({ code: expected.code, message: expected.message });
  expect((await statusFile())?.detail).toBe(expected.message);
});
it('handles poll expiry and expired persisted joins with an explicit retry', async () => {
  await client.join(link, 'Codex'); poll.reject(new KhalaClientError('join_expired', 'expired'));
  await vi.waitFor(async () => expect((await statusFile())?.detail).toBe('join_expired'));
  expect((await client.status()).state).toBe('idle');
  await writeJoinFile(filesForDir(dir), link, { ...created, link, expiresAt: '2020-01-01T00:00:00Z' });
  await expect(client.join(link, 'Codex')).rejects.toMatchObject({ code: 'join_expired' });
  poll = deferred<AgentCredentials>();
  await client.join(link, 'Codex'); expect(joinApi.requestJoin).toHaveBeenCalledTimes(2);
});
it('cleans up invite timeout and contains raw session errors', async () => {
  vi.mocked(session.waitForInvite).mockRejectedValue(new Error('invite_timeout'));
  await client.join(link, 'Codex'); poll.resolve(credentials);
  await vi.waitFor(async () => expect((await statusFile())?.detail).toBe('invite_timeout'));
  expect((await client.status()).state).toBe('disconnected');
  expect(session.stop).toHaveBeenCalledTimes(1); expect(await readStateFile(channelDir(), 'session.json')).toBeNull();
});
it('ends a join whose homeserver is unreachable with homeserver_unreachable, not confirmed_syncing, in status and the join tool', async () => {
  const { homeserverUnreachable } = await import('./join');
  startSession.mockRejectedValue(homeserverUnreachable(credentials.homeserver, Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_ABORTED' } })));
  joinApi.requestJoin.mockResolvedValueOnce({ ...created, autoConfirmed: true });
  poll.resolve(credentials);
  const tools = createKhalaTools({ harness: 'codex', clientFor: () => client });
  const call = (name: string, args: Record<string, unknown>) => tools.find(tool => tool.name === name)!.call(args, { id: 1, notification: false, meta: undefined });
  expect((await call('join', { link })).result).toMatchObject({ isError: true, structuredContent: { error: 'homeserver_unreachable',
    detail: 'https://matrix.example', osCode: 'UND_ERR_ABORTED', remedy: expect.stringContaining('Allow that host') } });
  expect(await statusFile()).toMatchObject({ state: 'disconnected', detail: 'homeserver_unreachable' });
  expect((await call('status', {})).result).toMatchObject({ structuredContent: { state: 'disconnected', detail: 'homeserver_unreachable' } });
});
describe('on a Node without Node-API 10, where the SQLite binding crashes the process (#1532)', () => {
  const versions = process.versions;
  beforeEach(() => {
    Object.defineProperty(process, 'versions', { configurable: true, value: { ...versions, napi: '9' } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    Object.defineProperty(process, 'versions', { configurable: true, value: versions });
    vi.mocked(console.error).mockRestore();
  });
  it('refuses a hosted join before asking the human to confirm, and says which Node to install', async () => {
    const join = createKhalaTools({ harness: 'codex', clientFor: () => client }).find(tool => tool.name === 'join')!;
    expect((await join.call({ link }, { id: 1, notification: false, meta: undefined })).result).toMatchObject({ isError: true,
      structuredContent: { error: 'update_required', detail: process.version, remedy: expect.stringContaining('Node 22.18') } });
    expect(joinApi.requestJoin).not.toHaveBeenCalled();
    expect(await statusFile()).toMatchObject({ detail: 'unsupported_node' });
    expect(console.error).toHaveBeenCalledWith(`khala: unsupported_node ${process.version}`);
  });
  it('never opens the encrypted store', async () => {
    const { openCryptoStore } = await import('./matrix/crypto-store');
    await expect(openCryptoStore(channelDir(), path.join(root, 'khala'), credentials)).rejects.toMatchObject({ code: 'update_required', message: 'unsupported_node' });
  });
});
it('checks the message server before anyone is asked to approve, and gives no link when it is blocked', async () => {
  const { homeserverUnreachable } = await import('./join');
  const homeserver = 'https://matrix.example';
  joinApi.requestJoin.mockResolvedValue({ ...created, homeserver });
  joinApi.checkHomeserver.mockRejectedValueOnce(homeserverUnreachable(homeserver, undefined));
  await expect(client.join(link, 'Codex')).rejects.toMatchObject({ code: 'homeserver_unreachable', extra: { detail: homeserver } });
  expect(await statusFile()).toMatchObject({ state: 'idle', detail: 'homeserver_unreachable' });
  expect(await readJoinFile(filesForDir(dir), link)).toBeNull();
  expect(joinApi.pollJoin).not.toHaveBeenCalled(); expect(joinApi.reportFailed).not.toHaveBeenCalled();
  // With the host allowed, joining again works and asks for approval.
  expect(await client.join(link, 'Codex')).toMatchObject({ confirmUrl: created.confirmUrl });
  expect(joinApi.checkHomeserver).toHaveBeenLastCalledWith(homeserver, {});
});
it('tells the approval page why an approved agent could not join', async () => {
  const { homeserverUnreachable } = await import('./join');
  const failWith = async (error: unknown, reason: string) => {
    joinApi.reportFailed.mockClear(); poll = deferred<AgentCredentials>();
    startSession.mockRejectedValueOnce(error);
    await client.join(link, 'Codex'); poll.resolve(credentials);
    await vi.waitFor(() => expect(joinApi.reportFailed).toHaveBeenCalledExactlyOnceWith({ origin: created.origin, joinId: created.joinId, pollSecret: created.pollSecret }, reason, {}));
    expect(await statusFile()).toMatchObject({ state: 'disconnected' });
  };
  await failWith(homeserverUnreachable(credentials.homeserver, undefined), 'homeserver_unreachable');
  await failWith(new Error('SECRET'), 'other');
});
it('reports no failure for a join that was never approved', async () => {
  await client.join(link, 'Codex'); poll.reject(new KhalaClientError('join_expired', 'expired'));
  await vi.waitFor(async () => expect((await statusFile())?.detail).toBe('join_expired'));
  await client.close();
  expect(joinApi.reportFailed).not.toHaveBeenCalled();
});
it('closes idempotently and cannot be revived by late credentials', async () => {
  await client.join(link, 'Codex');
  await Promise.all([client.close(), client.close()]);
  poll.resolve(credentials); await Promise.resolve();
  expect(startSession).not.toHaveBeenCalled(); expect(await readStateFile(channelDir(), 'session.json')).toBeNull();
  expect(await statusFile()).toEqual({ state: 'disconnected', detail: 'closed', updatedAt: now().toISOString() });
  await expect(client.join(link, 'Codex')).rejects.toMatchObject({ code: 'not_connected' });
});
it('stops a connected session once on close', async () => {
  await connected(); await client.close(); await client.close();
  expect(session.stop).toHaveBeenCalledTimes(1); expect(await readStateFile(channelDir(), 'session.json')).toBeNull();
  expect((await statusFile())?.channelName).toBe('Release room');
});
it('never reuses stale credentials or saved confirmation on process start', async () => {
  await ensureStateDir(dir); await writeStateFile(dir, 'session.json', credentials);
  await writeJoinFile(filesForDir(dir), link, { ...created, link });
  expect(await client.status()).toMatchObject({ state: 'idle', unread: 0, listeningMode: 'sync' });
  expect(await readStateFile(channelDir(), 'session.json')).toBeNull();
  await client.join(link, 'Codex'); expect(joinApi.requestJoin).toHaveBeenCalledTimes(1); expect(startSession).not.toHaveBeenCalled();
});
it('counts all unread kinds', async () => {
  await connected(); await appendInbox(channelDir(), toInboxEntry(message('$message')));
  await appendInbox(channelDir(), { ...toInboxEntry(message('$event')), kind: 'event' });
  expect((await client.status()).unread).toBe(2);
});
it('keeps different pending links independent when one expires', async () => {
  const expired = deferred<void>();
  const joined = deferred<void>();
  vi.mocked(session.roomName).mockImplementation(() => { joined.resolve(); return 'Release room'; });
  await client.join(link, 'Codex'); const oldPoll = poll;
  poll = deferred<AgentCredentials>();
  const nextLink = 'https://khala.example/join/ijklmnop';
  const nextCreated = { ...created, confirmUrl: 'https://khala.example/agent/confirm/next' };
  joinApi.requestJoin.mockResolvedValueOnce(nextCreated);
  expect(await client.join(nextLink, 'Codex')).toEqual({ state: 'awaiting_confirmation', confirmUrl: nextCreated.confirmUrl });
  expect(joinApi.requestJoin).toHaveBeenCalledTimes(2);
  expect(joinApi.requestJoin).toHaveBeenLastCalledWith({ link: nextLink, harness: 'codex', label: 'Codex', sessionId: 'test', rejoinSecret: expect.any(String) }, { env: { XDG_STATE_HOME: root } });
  const oldSignal = joinApi.pollJoin.mock.calls[0]![1]!.signal!;
  const nextSignal = joinApi.pollJoin.mock.calls[1]![1]!.signal!;
  expect(oldSignal.aborted).toBe(false);
  oldSignal.addEventListener('abort', () => expired.resolve(), { once: true });
  oldPoll.reject(new KhalaClientError('join_expired'));
  await expired.promise;
  expect(nextSignal.aborted).toBe(false);
  poll.resolve(credentials);
  // roomName is read after the attempt is joined; status then awaits its task.
  await joined.promise;
  expect((await client.status()).state).toBe('connected');
});
it('stops a session that finishes starting after close without reviving state', async () => {
  const starting = deferred<AgentMatrixSession>(); startSession.mockReturnValue(starting.promise);
  await client.join(link, 'Codex'); poll.resolve(credentials);
  await vi.waitFor(() => expect(startSession).toHaveBeenCalled());
  await client.close(); starting.resolve(session);
  await vi.waitFor(() => expect(session.stop).toHaveBeenCalledTimes(1));
  expect(joinApi.reportReady).not.toHaveBeenCalled();
  expect(await readStateFile(channelDir(), 'session.json')).toBeNull(); expect((await statusFile())?.detail).toBe('closed');
});
it('contains a session startup error without leaking its token', async () => {
  startSession.mockRejectedValue(new Error('SECRET'));
  await client.join(link, 'Codex'); poll.resolve(credentials);
  await vi.waitFor(async () => expect((await statusFile())?.state).toBe('disconnected'));
  expect((await statusFile())?.detail).toBe('internal_error'); expect(await readStateFile(channelDir(), 'session.json')).toBeNull();
});
it.each([
  ['a deleted install', () => startSession.mockRejectedValue(Object.assign(new Error('Cannot find module /SECRET/chunk.js'), { code: 'ERR_MODULE_NOT_FOUND' })), 'ERR_MODULE_NOT_FOUND'],
  ['a ready failure', () => joinApi.reportReady.mockRejectedValue(new KhalaClientError('internal_error', 'not_confirmed')), 'not_confirmed'],
])('names the cause of a join that fails after the claim: %s', async (_name, arrange, detail) => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  arrange();
  await client.join(link, 'Codex'); poll.resolve(credentials);
  await vi.waitFor(async () => expect((await statusFile())?.state).toBe('disconnected'));
  expect((await statusFile())?.detail).toBe(detail);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`khala: join_failed ${detail}`));
  expect(JSON.stringify(stderr.mock.calls)).not.toContain('SECRET');
  stderr.mockRestore();
});
it('falls back to the room id and propagates injected fetch and invite timeout', async () => {
  const fakeFetch = vi.fn<typeof fetch>();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now,
    startSession, joinApi, fetch: fakeFetch, inviteTimeoutMs: 321 });
  vi.mocked(session.roomName).mockReturnValue(undefined);
  await connected();
  expect((await client.status()).channelName).toBe(credentials.roomId);
  expect(joinApi.requestJoin).toHaveBeenCalledWith({ link, harness: 'codex', label: 'Codex', sessionId: 'test', rejoinSecret: expect.any(String) }, { fetch: fakeFetch, env: { XDG_STATE_HOME: root } });
  expect(joinApi.pollJoin.mock.calls[0]![1]?.fetch).toBe(fakeFetch);
  expect(joinApi.reportReady.mock.calls[0]![1]?.fetch).toBe(fakeFetch);
  expect(session.waitForInvite).toHaveBeenCalledWith(credentials.roomId, 321);
});

const channelEvent = (id: string, sender = '@khala_abc:s', key: string | undefined = 'key'): SessionMessage => ({
  ...message(id, sender), type: 'com.khala.event.v1', content: { v: 1, kind: 'ci.failed', summary: 'CI failed: test', body: 'fallback', ...(key !== undefined ? { key } : {}) },
});
it('dedupes keys across senders and drops own and malformed events before key consumption', async () => {
  await connected();
  handler!(channelEvent('$own', credentials.userId));
  handler!({ ...channelEvent('$bad'), content: { ...channelEvent('$bad').content, url: 'javascript:x' } });
  handler!(channelEvent('$first'));
  handler!(channelEvent('$duplicate', '@agent-other:s'));
  expect(await entries()).toEqual([{ ...toInboxEntry(message('$first'), 'Maya'), kind: 'event', body: 'CI failed: test', eventKind: 'ci.failed' }]);
  expect(waker).not.toHaveBeenCalled();
});
it('preserves message/event order and wakes only for messages', async () => {
  await connected();
  handler!(message('$1')); handler!(channelEvent('$2')); handler!(message('$3'));
  expect((await entries()).map(entry => [entry.eventId, entry.kind])).toEqual([['$1', 'message'], ['$2', 'event'], ['$3', 'message']]);
  expect(waker.mock.calls.map(([entry]) => entry.eventId)).toEqual(['$1', '$3']);
  expect((await client.status()).unread).toBe(3);
});
it('reads own events, skips invalid and duplicate keys per page, and keeps intake dedupe separate', async () => {
  await connected();
  handler!(channelEvent('$live')); await entries();
  const own = channelEvent('$own', credentials.userId);
  vi.mocked(session.history).mockResolvedValue({ messages: [message('$1'), own, channelEvent('$dup'), { ...channelEvent('$bad'), content: {} }, { ...channelEvent('$unkeyed1'), content: { v: 1, kind: 'custom', summary: 'unkeyed', body: '' } }, { ...channelEvent('$unkeyed2'), content: { v: 1, kind: 'custom', summary: 'unkeyed', body: '' } }], nextBefore: '$1' });
  for (let i = 0; i < 2; i++) {
    const page = await client.read(10);
    expect(page.messages.map(entry => entry.eventId)).toEqual(['$1', '$own', '$unkeyed1', '$unkeyed2']);
    expect(page.messages[1]).toMatchObject({ kind: 'event', sender: credentials.userId, body: 'CI failed: test' });
    expect(page.nextBefore).toBe('$1');
  }
  expect((await entries()).map(entry => entry.eventId)).toEqual(['$live']);
  expect(waker).not.toHaveBeenCalled();
});

it('buffers events racing join and dedupes without waking after join', async () => {
  const joining = deferred<void>(); vi.mocked(session.join).mockReturnValue(joining.promise);
  await client.join(link, 'Codex'); poll.resolve(credentials);
  await vi.waitFor(() => expect(session.join).toHaveBeenCalled());
  handler!(channelEvent('$early')); handler!(channelEvent('$duplicate', '@agent-other:s'));
  expect(await entries()).toEqual([]);
  joining.resolve();
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
  expect((await entries()).map(entry => [entry.eventId, entry.kind])).toEqual([['$early', 'event']]);
  expect(waker).not.toHaveBeenCalled();
});

function outgoingEvent(key?: string) {
  const encoded = encodeChannelEvent({ kind: 'ci.passed', summary: 'CI passed', ...(key === undefined ? {} : { key }) });
  if (!encoded.ok) throw new Error('invalid fixture');
  return encoded.value;
}
it('uses stable key-derived transaction ids and leaves unkeyed ids to the SDK', async () => {
  await connected();
  const content = outgoingEvent('retry-key');
  expect(await client.sendChannelEvent(content)).toEqual({ eventId: '$event' });
  await client.sendChannelEvent(content);
  await client.sendChannelEvent(outgoingEvent('another-key'));
  await client.sendChannelEvent(outgoingEvent());
  const calls = vi.mocked(session.sendChannelEvent).mock.calls;
  const expected = 'khev-' + createHash('sha256').update('retry-key').digest('hex').slice(0, 32);
  expect(calls[0]).toEqual([credentials.roomId, content, expected]);
  expect(calls[1]?.[2]).toBe(expected);
  expect(calls[2]?.[2]).toMatch(/^khev-[0-9a-f]{32}$/);
  expect(calls[2]?.[2]).not.toBe(expected);
  expect(calls[3]?.[2]).toBeUndefined();
  expect(waker).not.toHaveBeenCalled();
});
it('guards event sends and restores connected status after retry', async () => {
  const content = outgoingEvent();
  await expect(client.sendChannelEvent(content)).rejects.toMatchObject({ code: 'not_connected' });
  expect(session.sendChannelEvent).not.toHaveBeenCalled();
  await connected();
  vi.mocked(session.sendChannelEvent).mockRejectedValueOnce(new Error('SECRET'));
  await expect(client.sendChannelEvent(content)).rejects.toMatchObject({ code: 'send_failed', message: 'send_failed' });
  expect(await statusFile()).toEqual({ state: 'send_failed', detail: 'send_failed', heartbeatAt: now().toISOString(), owner: { pid: process.pid, startTime: expect.any(String) }, channelName: 'Release room', updatedAt: now().toISOString() });
  expect(await client.sendChannelEvent(content)).toEqual({ eventId: '$event' });
  expect((await statusFile())?.state).toBe('connected');
});
it('revalidates and canonicalizes content before reaching the session', async () => {
  await connected();
  await expect(client.sendChannelEvent({ ...outgoingEvent(), url: 'javascript:alert(1)' })).rejects.toMatchObject({ code: 'internal_error', message: 'invalid_event' });
  expect(session.sendChannelEvent).not.toHaveBeenCalled();
  expect((await statusFile())?.state).toBe('connected');
  await client.sendChannelEvent({ ...outgoingEvent(), body: 'raw body' });
  expect(session.sendChannelEvent).toHaveBeenCalledWith(credentials.roomId, outgoingEvent(), undefined);
});

it('routes a real Aiur fixture from the tool through the client to the joined session', async () => {
  await connected();
  const tool = createKhalaTools({ harness: 'codex', clientFor: () => client }).find(tool => tool.name === 'event')!;
  const response = await tool.call({ aiur: ready, ticketPrefix: 'AIUR-' }, { id: 1, notification: false, meta: undefined });
  expect(response.result).toMatchObject({ structuredContent: { eventId: '$event' }, content: [{ type: 'text', text: 'Posted channel event: AIUR-395 review requested · feat/events-cursor' }] });
  expect(session.sendChannelEvent).toHaveBeenCalledExactlyOnceWith(credentials.roomId,
    expect.objectContaining({ v: 1, body: 'AIUR-395 review requested · feat/events-cursor', key: 'pr:aiur-team/aiur:ready_for_review:412:3f9c2ab0d1' }),
    'khev-' + createHash('sha256').update('pr:aiur-team/aiur:ready_for_review:412:3f9c2ab0d1').digest('hex').slice(0, 32));
  expect(waker).not.toHaveBeenCalled();
});

const modeCommand = (content: unknown = { v: 1, agent: credentials.userId, mode: 'async' }, sender = '@owner:s'): SessionModeCommand => ({ eventId: '$mode', roomId: credentials.roomId, sender, ts: now().getTime(), content });
it('applies owner commands, echoes member state and keeps commands out of the inbox', async () => {
  await connected(); modeHandler!(modeCommand());
  expect((await client.status()).listeningMode).toBe('async');
  expect(await readStateFile(channelDir(), 'mode.json')).toEqual({ mode: 'async', changedBy: 'owner', eventId: '$mode', eventTs: now().getTime(), updatedAt: now().toISOString() });
  expect(session.publishListeningMode).toHaveBeenCalledWith(credentials.roomId, 'async', expect.any(AbortSignal));
  expect(await entries()).toEqual([]); expect(waker).not.toHaveBeenCalled();
});
it.each([
  modeCommand(undefined, '@other:s'),
  modeCommand({ v: 1, agent: '@other-agent:s', mode: 'async' }),
  modeCommand({ v: 1, agent: credentials.userId, mode: 'loud' }),
  modeCommand({ v: 1, agent: credentials.userId, mode: 'async', extra: true }),
  { ...modeCommand(), roomId: '!other:s' },
])('ignores unauthorized or malformed mode command %j', async command => {
  await connected(); modeHandler!(command); await client.status();
  expect(await readStateFile(channelDir(), 'mode.json')).toBeNull();
  expect(session.publishListeningMode).not.toHaveBeenCalled(); expect(await entries()).toEqual([]);
});
it('ignores all commands without an inviter', async () => {
  vi.mocked(session.inviter).mockReturnValue(undefined); await connected(); modeHandler!(modeCommand());
  expect((await client.status()).listeningMode).toBe('sync'); expect(session.publishListeningMode).not.toHaveBeenCalled();
});
it('keeps local mode and connected status when member publishing fails', async () => {
  vi.mocked(session.publishListeningMode).mockRejectedValue(new Error('publish failed'));
  await connected(); modeHandler!(modeCommand());
  expect(await client.status()).toMatchObject({ state: 'connected', listeningMode: 'async' });
});
it('buffers commands delivered during join until inviter capture is complete', async () => {
  vi.mocked(session.join).mockImplementation(async () => { modeHandler!(modeCommand()); });
  await connected(); expect((await client.status()).listeningMode).toBe('async');
});
it('starts a fresh membership in sync', async () => {
  await connected(); modeHandler!(modeCommand()); await client.status();
  await client.join('https://khala.example/join/ijklmnop', 'Codex');
  await vi.waitFor(() => expect(session.stop).toHaveBeenCalledOnce());
  await vi.waitFor(async () => expect((await client.status()).listeningMode).toBe('sync'));
});

it('preserves message and command arrival order while joining', async () => {
  vi.mocked(session.join).mockImplementation(async () => {
    modeHandler!(modeCommand()); handler!(message('$before'));
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'sync' }), eventId: '$sync-mode' });
    handler!(message('$after'));
  });
  await connected(); expect(await client.status()).toMatchObject({ listeningMode: 'sync', unread: 1 });
  expect((await entries()).map(e => e.eventId)).toEqual(['$before', '$after']);
});

it('releases stalled member echoes after the deadline so intake and status continue', async () => {
  await connected();
  const publishing = deferred<void>();
  vi.mocked(session.publishListeningMode).mockImplementation(() => { publishing.resolve(); return new Promise(() => {}); });
  vi.useFakeTimers();
  try {
    modeHandler!(modeCommand());
    await publishing.promise;
    handler!(message('$after-mode'));
    let finished = false;
    const status = client.status().then(value => { finished = true; return value; });
    await vi.advanceTimersByTimeAsync(4999); expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await status).toMatchObject({ state: 'connected', listeningMode: 'async', unread: 1 });
    expect(vi.mocked(session.publishListeningMode).mock.calls[0]![2]?.aborted).toBe(true);
    await client.close();
  } finally { vi.useRealTimers(); }
});
it('cancels a stalled member echo when closing without waiting for its deadline', async () => {
  await connected();
  vi.mocked(session.publishListeningMode).mockImplementation(() => new Promise(() => {}));
  modeHandler!(modeCommand());
  await vi.waitFor(() => expect(session.publishListeningMode).toHaveBeenCalledOnce());
  await client.close();
  expect(vi.mocked(session.publishListeningMode).mock.calls[0]![2]?.aborted).toBe(true);
});

it('waits for auto-confirmed handshake and preserves local credentials', async () => {
  joinApi.requestJoin.mockResolvedValueOnce({ ...created, autoConfirmed: true });
  poll.resolve({ ...credentials, transport: 'local' });
  expect(await client.join(link, 'Codex')).toEqual({ state: 'connected', channelName: 'Release room', channels: [credentials.roomId] });
  expect((await client.status()).state).toBe('connected');
  const calls = [joinApi.pollJoin, startSession, session.onMessage, joinApi.reportReady, session.waitForInvite, session.join].map(fn => vi.mocked(fn).mock.invocationCallOrder[0]!);
  expect(calls).toEqual([...calls].sort((a, b) => a - b));
  expect(await readStateFile(channelDir(), 'session.json')).toEqual({ ...credentials, transport: 'local' });
});
it('returns an auto-confirmed fallback, coalesces pending joins and connects later', async () => {
  await client.close();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now, startSession, joinApi, autoConfirmWaitMs: 50 });
  const invite = deferred<void>();
  vi.mocked(session.waitForInvite).mockReturnValue(invite.promise);
  joinApi.requestJoin.mockResolvedValueOnce({ ...created, autoConfirmed: true });
  poll.resolve(credentials);
  const fallback = { state: 'awaiting_confirmation', confirmUrl: created.confirmUrl, autoConfirmed: true };
  expect(await client.join(link, 'Codex')).toEqual(fallback);
  expect((await client.status()).state).toBe('joining');
  expect(await client.join(link, 'Codex')).toEqual(fallback);
  invite.resolve();
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
});
it('fails auto-confirmed joins promptly without exposing secrets', async () => {
  joinApi.requestJoin.mockResolvedValueOnce({ ...created, autoConfirmed: true });
  startSession.mockRejectedValueOnce(new Error('SECRET POLL'));
  poll.resolve(credentials);
  const error = await client.join(link, 'Codex').catch(error => error);
  expect(error).toBeInstanceOf(KhalaClientError);
  expect(error.code).toBe('internal_error');
  expect(String(error)).not.toMatch(/SECRET|POLL/);
  expect((await client.status()).state).toBe('disconnected');
});
it('preserves expiry status when an auto-confirmed attempt expires', async () => {
  joinApi.requestJoin.mockResolvedValueOnce({ ...created, autoConfirmed: true });
  joinApi.pollJoin.mockRejectedValueOnce(new KhalaClientError('join_expired', 'expired'));
  await expect(client.join(link, 'Codex')).rejects.toMatchObject({ code: 'join_expired' });
  expect(await statusFile()).toMatchObject({ state: 'idle', detail: 'join_expired' });
});
it('closes during an auto-confirm wait without retaining timers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    joinApi.requestJoin.mockResolvedValueOnce({ ...created, autoConfirmed: true });
    const pending = client.join(link, 'Codex');
    const rejected = expect(pending).rejects.toMatchObject({ code: 'not_connected' });
    // Wait for real filesystem work without advancing the auto-confirm deadline.
    while (vi.getTimerCount() === 0) await new Promise<void>(resolve => setImmediate(resolve));
    expect(vi.getTimerCount()).toBe(1);
    await client.close();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
it('keeps the hosted immediate return shape unchanged', async () => {
  const result = await client.join(link, 'Codex');
  expect(result).toEqual({ state: 'awaiting_confirmation', confirmUrl: created.confirmUrl });
  expect(Object.keys(result)).toEqual(['state', 'confirmUrl']);
  expect(startSession).not.toHaveBeenCalled();
});
it('caches the own hosted default username after connecting', async () => {
  vi.mocked(session.displayName).mockImplementation(id => id === credentials.userId ? 'kevin-Codex' : 'other-Claude');
  await connected();
  await client.status();
  expect(JSON.parse(await fs.readFile(path.join(root, 'khala', 'hosted-profile.json'), 'utf8'))).toMatchObject({ v: 1, username: 'kevin' });
});
it('does not cache a renamed hosted agent', async () => {
  vi.mocked(session.displayName).mockReturnValue('reviewer');
  await connected();
  await client.status();
  await expect(fs.stat(path.join(root, 'khala', 'hosted-profile.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('does not cache a local transport username', async () => {
  vi.mocked(session.displayName).mockReturnValue('kevin-Codex');
  await client.join(link, 'Codex');
  poll.resolve({ ...credentials, transport: 'local' });
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
  await client.status();
  await expect(fs.stat(path.join(root, 'khala', 'hosted-profile.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('contains hosted cache write failure through status and close', async () => {
  await fs.mkdir(path.join(root, 'khala', 'hosted-profile.json'), { recursive: true, mode: 0o700 });
  vi.mocked(session.displayName).mockReturnValue('kevin-Codex');
  await connected();
  expect((await client.status()).state).toBe('connected');
  await expect(client.close()).resolves.toBeUndefined();
});

it('goes quiet while its owner archives the channel and listens again on unarchive', async () => {
  let archived = true;
  let onArchived: ((roomId: string, archived: boolean) => void) | undefined;
  session.ownerArchived = () => archived;
  session.onOwnerArchived = callback => { onArchived = callback; return () => { onArchived = undefined; }; };
  await connected();
  expect(await client.status()).toMatchObject({ listeningMode: 'sync', archived: true });
  expect(await readListeningMode(channelFiles(filesForDir(dir), credentials.roomId))).toBe('mute');
  archived = false; onArchived!(credentials.roomId, false);
  await vi.waitFor(async () => expect(await client.status()).not.toHaveProperty('archived'));
  expect(await readListeningMode(channelFiles(filesForDir(dir), credentials.roomId))).toBe('sync');
  onArchived!('!other:s', true);
  expect(await client.status()).not.toHaveProperty('archived');
  onArchived!(credentials.roomId, true);
  await vi.waitFor(async () => expect((await client.status()).archived).toBe(true));
});
it('keeps a saved archive on rejoin when no owner notice arrived this session', async () => {
  const files = channelFiles(filesForDir(dir), credentials.roomId);
  await fs.mkdir(path.dirname(files.mode), { recursive: true, mode: 0o700 });
  await fs.writeFile(files.mode, JSON.stringify({ mode: 'sync', archived: true }), { mode: 0o600 });
  session.ownerArchived = () => undefined; session.listeningMode = () => 'sync';
  await connected();
  expect(await client.status()).toMatchObject({ archived: true });
});

describe('agent-initiated listening mode', () => {
  const notices = () => vi.mocked(session.sendChannelEvent).mock.calls.map(call => (call[1] as { summary: string }).summary);
  it('applies an owner request in any direction, publishes member state and posts a visible event', async () => {
    vi.mocked(session.displayName).mockReturnValue('Maker-PC');
    await connected();
    expect(await client.setMode('steer', { trigger: 'owner_request', reason: 'owner asked' })).toEqual({ channel: 'Release room', previous: 'sync', mode: 'steer' });
    expect(session.publishListeningMode).toHaveBeenCalledWith(credentials.roomId, 'steer', expect.any(AbortSignal));
    expect(await readStateFile(channelDir(), 'mode.json')).toEqual({ mode: 'steer', changedBy: 'agent', reason: 'owner asked', updatedAt: now().toISOString() });
    await client.setMode('async', { trigger: 'owner_request', reason: 'switch to async' });
    expect(notices()).toEqual(['Maker-PC switched to steer: owner asked', 'Maker-PC switched to async: switch to async']);
    expect((await client.status()).listeningMode).toBe('async');
  });
  it('lets the agent lower its own attention but never raise it', async () => {
    await connected();
    expect(await client.setMode('async', { trigger: 'self', reason: 'not my task' })).toMatchObject({ previous: 'sync', mode: 'async' });
    await expect(client.setMode('sync', { trigger: 'self', reason: 'interesting again' })).rejects.toMatchObject({ code: 'mode_refused', extra: { reason: 'raise_requires_owner_request' } });
    expect(session.publishListeningMode).toHaveBeenCalledTimes(1);
    expect((await client.status()).listeningMode).toBe('async');
  });
  it('lets the agent lower itself to mute but never raise from it', async () => {
    await connected();
    expect(await client.setMode('mute', { trigger: 'self', reason: 'done here' })).toMatchObject({ previous: 'sync', mode: 'mute' });
    await expect(client.setMode('async', { trigger: 'self', reason: 'pings again' })).rejects.toMatchObject({ code: 'mode_refused', extra: { reason: 'raise_requires_owner_request' } });
    expect((await client.status()).listeningMode).toBe('mute');
  });
  it('a newer owner command wins over the agent change; a replayed older one does not undo it', async () => {
    await connected();
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'steer' }), eventId: '$first' });
    expect((await client.status()).listeningMode).toBe('steer');
    await client.setMode('async', { trigger: 'self', reason: 'quiet' });
    expect(await readStateFile(channelDir(), 'mode.json')).toMatchObject({ changedBy: 'agent', eventId: '$first', eventTs: now().getTime() });
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'steer' }), eventId: '$first' });
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'sync' }), eventId: '$older', ts: now().getTime() - 1 });
    expect((await client.status()).listeningMode).toBe('async');
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'steer' }), eventId: '$new', ts: now().getTime() + 1 });
    expect((await client.status()).listeningMode).toBe('steer');
    await expect(client.setMode('steer', { trigger: 'self', reason: 'x' })).resolves.toMatchObject({ mode: 'steer' });
    expect(await readStateFile(channelDir(), 'mode.json')).toMatchObject({ changedBy: 'owner', eventId: '$new' });
  });
  it('refuses while the owner has archived the channel', async () => {
    session.ownerArchived = () => true;
    await connected();
    await expect(client.setMode('async', { trigger: 'owner_request', reason: 'x' })).rejects.toMatchObject({ code: 'mode_refused', extra: { reason: 'archived' } });
  });
  it('refuses while the owner has locked the mode; the lock survives owner mode changes until unlocked', async () => {
    await connected();
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'sync', locked: true }), eventId: '$lock', ts: now().getTime() + 1 });
    await vi.waitFor(async () => expect(await client.status()).toMatchObject({ modeLocked: true, channels: [expect.objectContaining({ modeLocked: true })] }));
    await expect(client.setMode('async', { trigger: 'self', reason: 'x' })).rejects.toMatchObject({ code: 'mode_refused', extra: { reason: 'locked' } });
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'steer' }), eventId: '$steer', ts: now().getTime() + 2 });
    await vi.waitFor(async () => expect(await client.status()).toMatchObject({ listeningMode: 'steer', modeLocked: true }));
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'steer', locked: false }), eventId: '$unlock', ts: now().getTime() + 3 });
    await vi.waitFor(async () => expect(await client.status()).not.toHaveProperty('modeLocked'));
    await expect(client.setMode('async', { trigger: 'self', reason: 'x' })).resolves.toMatchObject({ mode: 'async' });
  });
  it('ignores a lock from anyone but its inviter', async () => {
    await connected();
    modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'sync', locked: true }, '@other:s'), eventId: '$lock', ts: now().getTime() + 1 });
    await expect(client.setMode('async', { trigger: 'self', reason: 'x' })).resolves.toMatchObject({ mode: 'async' });
  });
  it('fails without changing local state when member publishing fails', async () => {
    vi.mocked(session.publishListeningMode).mockRejectedValue(new Error('publish failed'));
    await connected();
    await expect(client.setMode('async', { trigger: 'self', reason: 'x' })).rejects.toMatchObject({ code: 'send_failed' });
    expect((await client.status()).listeningMode).toBe('sync');
    expect(session.publishListeningMode).toHaveBeenLastCalledWith(credentials.roomId, 'sync', expect.any(AbortSignal));
    expect(session.sendChannelEvent).not.toHaveBeenCalled();
  });
  it('never lowers by default; once the owner opts in, lowers to async after the listener timeout without a human message; agent chatter never resets it, an owner raise does, Off disables it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const start = now().getTime();
    let t = start;
    const at = (minutes: number) => { t = start + minutes * 60_000; };
    await client.close();
    client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now: () => new Date(t), startSession, joinApi });
    vi.mocked(session.displayName).mockReturnValue('Maker-PC');
    const beat = async () => { await vi.advanceTimersByTimeAsync(15_000); await client.status(); };
    const owner = (eventId: string, content: Record<string, unknown>) => modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, ...content }), eventId, ts: t });
    try {
      await connected();
      at(30); handler!({ ...message('$human'), ts: t });
      at(80); handler!({ ...message('$agent', '@agent-peer:s'), ts: t });
      await beat();
      expect((await client.status()).listeningMode).toBe('sync');
      // Off by default: no timeout until the owner opts this channel in.
      at(91); await beat();
      expect((await client.status()).listeningMode).toBe('sync');
      at(92); owner('$on', { mode: 'sync', idleMuteMin: 60 }); await beat();
      at(151); await beat();
      expect((await client.status()).listeningMode).toBe('sync');
      at(153); await beat();
      await vi.waitFor(async () => expect((await client.status()).listeningMode).toBe('async'));
      expect(session.publishListeningMode).toHaveBeenLastCalledWith(credentials.roomId, 'async', expect.any(AbortSignal));
      expect(notices()).toEqual(['Maker-PC switched to async: no human message for 1 hr']);
      // An owner raise restarts the clock; the owner's 15 min choice applies from then.
      at(160); owner('$raise', { mode: 'steer', idleMuteMin: 15 });
      await vi.waitFor(async () => expect((await client.status()).listeningMode).toBe('steer'));
      await vi.waitFor(async () => expect(await readStateFile(channelDir(), 'mode.json')).toMatchObject({
        mode: 'steer', changedBy: 'owner', idleMuteMin: 15, updatedAt: new Date(t).toISOString(),
      }));
      at(174); await beat();
      expect((await client.status()).listeningMode).toBe('steer');
      at(176); await beat();
      await vi.waitFor(async () => expect((await client.status()).listeningMode).toBe('async'));
      expect(notices().at(-1)).toBe('Maker-PC switched to async: no human message for 15 min');
      at(180); owner('$off', { mode: 'sync', idleMuteMin: 0 });
      await vi.waitFor(async () => expect((await client.status()).listeningMode).toBe('sync'));
      await vi.waitFor(async () => expect(await readStateFile(channelDir(), 'mode.json')).toMatchObject({
        mode: 'sync', changedBy: 'owner', idleMuteMin: 0, updatedAt: new Date(t).toISOString(),
      }));
      at(5000); await beat();
      expect((await client.status()).listeningMode).toBe('sync');
    } finally { vi.useRealTimers(); }
  });
  it('posts a visible event before leaving with a reason', async () => {
    vi.mocked(session.displayName).mockReturnValue('Maker-PC');
    await connected();
    await client.leave('Release room', 'my part is finished');
    expect(notices()).toEqual(['Maker-PC left: my part is finished']);
  });
});

it('restores the listening mode from the joined member rather than stale process state', async () => {
  session.listeningMode = () => 'async';
  await connected();
  expect((await client.status()).listeningMode).toBe('async');
  expect(await readStateFile(channelDir(), 'mode.json')).toEqual({ mode: 'async' });
});

it('sends the sanitised session title instead of the model name when joining', async () => {
  await fs.writeFile(path.join(root, 'session_index.jsonl'), JSON.stringify({ id: 'test', thread_name: 'My Chat!' }) + '\n');
  const titled = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root, CODEX_HOME: root }, now, startSession, joinApi });
  try {
    await titled.join(link, 'Codex');
    expect(joinApi.requestJoin).toHaveBeenLastCalledWith(expect.objectContaining({ label: 'MyChat' }), expect.anything());
  } finally { await titled.close(); }
});

it('replaces a rejoin.json that parses but holds an invalid secret instead of failing every start', async () => {
  await ensureStateDir(dir);
  await writeStateFile(dir, 'rejoin.json', { secret: 'not-a-secret' });
  await client.join(link, 'Codex');
  const secret = (await readStateFile<{ secret: string }>(dir, 'rejoin.json'))!.secret;
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect((await fs.stat(path.join(dir, 'rejoin.json'))).mode & 0o777).toBe(0o600);
  expect(joinApi.requestJoin).toHaveBeenCalledWith({ link, harness: 'codex', label: 'Codex', sessionId: 'test', rejoinSecret: secret }, { env: { XDG_STATE_HOME: root } });
  expect((await client.status()).state).not.toBe('error');
  await client.close();
  const restarted = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now, startSession, joinApi });
  try {
    await restarted.join(link, 'Codex');
    expect(joinApi.requestJoin).toHaveBeenLastCalledWith(expect.objectContaining({ rejoinSecret: secret }), { env: { XDG_STATE_HOME: root } });
  } finally { await restarted.close(); }
});

it('never sends a rejoin identity for Cursor windows that share cursor-default on one machine (hosted)', async () => {
  // Hosted twin of the real-helper regression in local/serve.test.ts: both windows share one
  // state dir, so a shared secret would make the control plane give them one Matrix identity.
  const env = { XDG_STATE_HOME: root };
  const windows = [0, 1].map(() => createKhalaAgentClient({ harness: 'cursor', sessionId: 'cursor-default', env, now, startSession, joinApi }));
  try {
    for (const window of windows) await window.join(link, 'Cursor');
    expect(joinApi.requestJoin.mock.calls.map(call => call[0])).toEqual([
      { link, harness: 'cursor', label: 'Cursor' }, { link, harness: 'cursor', label: 'Cursor' },
    ]);
    expect(await readStateFile(resolveStateDir('cursor', 'cursor-default', env), 'rejoin.json')).toBeNull();
  } finally { await Promise.all(windows.map(window => window.close())); }
});

it('process sources create fresh hosted members and never persist a rejoin secret', async () => {
  const env = { XDG_STATE_HOME: root };
  const clients = [0, 1].map(() => createKhalaAgentClient({ harness: 'codex', sessionId: 'proc-100-start-100',
    rejoinable: false, env, now, startSession, joinApi }));
  try {
    for (const client of clients) await client.join(link, 'Codex');
    expect(joinApi.requestJoin.mock.calls.map(call => call[0])).toEqual([
      { link, harness: 'codex', label: 'Codex' }, { link, harness: 'codex', label: 'Codex' },
    ]);
    expect(await readStateFile(resolveStateDir('codex', 'proc-100-start-100', env), 'rejoin.json')).toBeNull();
  } finally { await Promise.all(clients.map(client => client.close())); }
});

it('delivers member renames once, including self changes, without waking on events', async () => {
  await connected();
  const renamed: SessionMessage = { ...message('$rename', credentials.userId), type: 'm.room.member',
    content: { membership: 'join', displayname: 'reviewer' }, previousContent: { membership: 'join', displayname: 'kevin-Codex' } };
  handler!(renamed); handler!(renamed);
  handler!({ ...renamed, eventId: '$mode', previousContent: renamed.content });
  expect(await entries()).toEqual([expect.objectContaining({ eventId: '$rename', kind: 'event', body: 'kevin-Codex is now reviewer' })]);
  expect(waker).not.toHaveBeenCalled();
  vi.mocked(session.history).mockResolvedValue({ messages: [renamed] });
  expect((await client.read(30)).messages).toEqual(await entries());
});

it('reports the current own display name and drops it after disconnecting', async () => {
  await connected();
  vi.mocked(session.displayName).mockImplementation(user => user === credentials.userId ? 'reviewer' : undefined);
  expect(await client.status()).toMatchObject({ displayName: 'reviewer' });
  vi.mocked(session.displayName).mockReturnValue('kev-Codex');
  expect(await client.status()).toMatchObject({ displayName: 'kev-Codex' });
  await client.close();
  expect(await client.status()).not.toHaveProperty('displayName');
});

it('tells delivery frames and read who "you" are, and follows a rename (#1089)', async () => {
  let own = 'kev-Codex';
  vi.mocked(session.displayName).mockImplementation(user => user === credentials.userId ? own : user === '@khala_abc:s' ? 'Maya' : undefined);
  await connected();
  expect(await statusFile()).toMatchObject({ state: 'connected', displayName: 'kev-Codex' });
  async function frame(): Promise<string> {
    // Part 3 owns hook channel enumeration; provide the legacy fixture for rendering here.
    await fs.copyFile(path.join(channelDir(), 'inbox.jsonl'), path.join(dir, 'inbox.jsonl'));
    let out = '';
    await deliver(JSON.stringify({ session_id: 'test', hook_event_name: 'UserPromptSubmit' }), ['--harness', 'codex'],
      { stdout: { write: (text: string) => { out += text; } }, stderr: { write: () => {} }, env: { XDG_STATE_HOME: root }, now });
    return JSON.parse(out).hookSpecificOutput.additionalContext;
  }
  handler!(message('$hello'));
  await vi.waitFor(async () => expect(await entries()).toHaveLength(1));
  const first = await frame();
  expect(first).toContain('<khala-channel-messages channel="Release room" you="kev-Codex" count="1">');
  expect(first).toContain('\nYou are kev-Codex in this channel; messages that name or @mention you are addressed to you.\n');
  expect(await client.read(5)).toMatchObject({ you: 'kev-Codex' });
  // The rename event names the new name before the session state catches up (Matrix timing).
  handler!({ ...message('$rename', credentials.userId), type: 'm.room.member',
    content: { membership: 'join', displayname: 'Scout' }, previousContent: { membership: 'join', displayname: 'kev-Codex' } });
  handler!(message('$after'));
  await vi.waitFor(async () => expect(await entries()).toHaveLength(3));
  expect(await statusFile()).toMatchObject({ displayName: 'Scout' });
  const second = await frame();
  expect(second).toContain(' you="Scout" ');
  expect(second).toContain('You are Scout in this channel;');
  expect(second).toContain('kev-Codex is now Scout');
  own = 'Scout';
  expect(await client.read(5)).toMatchObject({ you: 'Scout' });
  expect(await client.status()).toMatchObject({ displayName: 'Scout' });
});

it('another member cannot set my you= name via content.user (hosted)', async () => {
  vi.mocked(session.displayName).mockImplementation(user => user === credentials.userId ? 'kev-Codex' : user === '@khala_abc:s' ? 'Maya' : undefined);
  await connected();
  handler!({ ...message('$spoof', '@khala_abc:s'), type: 'm.room.member',
    content: { membership: 'join', displayname: 'Maya', user: credentials.userId }, previousContent: { membership: 'join', displayname: 'Mayb' } });
  handler!(message('$after'));
  await vi.waitFor(async () => expect((await entries()).length).toBeGreaterThanOrEqual(2));
  expect(await statusFile()).toMatchObject({ displayName: 'kev-Codex' });
});

it('a local owner-authored rename cascade still updates you=', async () => {
  vi.mocked(session.displayName).mockImplementation(user => user === credentials.userId ? 'kev-Codex' : user === '@khala_abc:s' ? 'Maya' : undefined);
  await client.join(link, 'Codex');
  poll.resolve({ ...credentials, transport: 'local' });
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
  // A local non-owner cannot use content.user either.
  handler!({ ...message('$spoof', '@khala_abc:s'), type: 'm.room.member',
    content: { membership: 'join', displayname: 'Maya', user: credentials.userId }, previousContent: { membership: 'join', displayname: 'Mayb' } });
  handler!(message('$mid'));
  await vi.waitFor(async () => expect((await entries()).length).toBeGreaterThanOrEqual(2));
  expect(await statusFile()).toMatchObject({ displayName: 'kev-Codex' });
  handler!({ ...message('$cascade', '@khala_owner:local'), type: 'm.room.member',
    content: { membership: 'join', displayname: 'kevin-Codex', user: credentials.userId }, previousContent: { membership: 'join', displayname: 'kev-Codex' } });
  await vi.waitFor(async () => expect(await statusFile()).toMatchObject({ displayName: 'kevin-Codex' }));
  await fs.copyFile(path.join(channelDir(), 'inbox.jsonl'), path.join(dir, 'inbox.jsonl'));
  let out = '';
  await deliver(JSON.stringify({ session_id: 'test', hook_event_name: 'UserPromptSubmit' }), ['--harness', 'codex'],
    { stdout: { write: (text: string) => { out += text; } }, stderr: { write: () => {} }, env: { XDG_STATE_HOME: root }, now });
  expect(JSON.parse(out).hookSpecificOutput.additionalContext).toContain(' you="kevin-Codex" ');
});

async function multiClient(names = ['A', 'B']) {
  await client.close();
  const controls = names.map((name, index) => {
    const creds = { ...credentials, roomId: `!${name}:local`, userId: `@agent-${index}:local`, transport: 'local' as const };
    let receive: ((message: SessionMessage) => void) | undefined;
    let mode: ((command: SessionModeCommand) => void) | undefined;
    let ended: ((reason: 'removed') => void) | undefined;
    const ownSession = { ...session, userId: creds.userId,
      displayName: vi.fn(() => `owner-Codex-${index}`), roomName: vi.fn(() => name),
      send: vi.fn(async () => ({ eventId: `$sent-${name}` })), sendChannelEvent: vi.fn(async () => ({ eventId: `$event-${name}` })),
      stop: vi.fn(async () => {}), listeningMode: vi.fn(() => 'sync' as const),
      onMessage: vi.fn(callback => { receive = callback; return () => {}; }) as typeof session.onMessage,
      onListeningModeCommand: vi.fn(callback => { mode = callback; return () => {}; }) as typeof session.onListeningModeCommand,
      onEnded: (callback: (reason: 'removed') => void) => { ended = callback; return () => {}; },
    };
    return { creds, session: ownSession, receive: (input: SessionMessage) => receive!(input), mode: (input: SessionModeCommand) => mode!(input), ended: () => ended!('removed') };
  });
  const api = {
    requestJoin: vi.fn(async (input: Parameters<typeof requestJoin>[0]) => ({ ...created, joinId: input.link, autoConfirmed: true as const })),
    pollJoin: vi.fn(async (input: Parameters<typeof pollJoin>[0]) => controls[Number(input.joinId.split('/').at(-1))]!.creds),
    reportReady: vi.fn(async () => {}),
  };
  const start = vi.fn(async (creds: AgentCredentials) => controls.find(item => item.creds.roomId === creds.roomId)!.session);
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: api, startSession: start });
  const files = filesForDir(resolveStateDir('codex', 'multi', { XDG_STATE_HOME: root }));
  const join = (index: number) => client.join(`http://127.0.0.1:47830/join/${index}`, 'Codex');
  const inbox = async (index: number) => {
    await client.status();
    try { return (await fs.readFile(channelFiles(files, controls[index]!.creds.roomId).inbox, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
    catch { return []; }
  };
  return { controls, api, files, join, inbox, start };
}

it('joins different channels concurrently, retains intake, and requires explicit routing', async () => {
  const f = await multiClient();
  const [a, b] = await Promise.all([f.join(0), f.join(1)]);
  expect(a.state).toBe('connected'); expect(b.state).toBe('connected');
  f.controls[0]!.receive({ ...message('$after-B'), roomId: f.controls[0]!.creds.roomId });
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(['$after-B']);
  expect((await client.status()).channels).toEqual([
    expect.objectContaining({ channel: 'A', state: 'connected', you: 'owner-Codex-0', unread: 1 }),
    expect.objectContaining({ channel: 'B', state: 'connected', you: 'owner-Codex-1', unread: 0 }),
  ]);
  const channels = [{ channel: 'A', roomId: '!A:local' }, { channel: 'B', roomId: '!B:local' }];
  for (const operation of [() => client.send('wrong'), () => client.sendChannelEvent({ v: 1, kind: 'test', summary: 'test', body: 'test' })]) {
    await expect(operation()).rejects.toMatchObject({ code: 'channel_required', extra: { channels } });
  }
  expect(f.controls[0]!.session.send).not.toHaveBeenCalled();
  expect(f.controls[1]!.session.send).not.toHaveBeenCalled();
  await client.send('routed', '#b');
  expect(f.controls[1]!.session.send).toHaveBeenCalledExactlyOnceWith('!B:local', 'routed');
  expect((await client.status('!A:local')).channelName).toBe('A');
});
it('reads every joined channel when no channel is given, labelling each message', async () => {
  const f = await multiClient();
  await Promise.all([f.join(0), f.join(1)]);
  f.controls.forEach((control, index) => {
    control.session.history = vi.fn(async () => ({ messages: [{ ...message(`$m${index}`), roomId: control.creds.roomId, ts: now().getTime() - index * 1000 }] }));
  });
  const read = await client.read(10);
  expect(read.messages.map(entry => [entry.eventId, entry.channel])).toEqual([['$m1', 'B'], ['$m0', 'A']]);
  expect(read.channels).toEqual([
    expect.objectContaining({ channel: 'A', roomId: '!A:local', you: 'owner-Codex-0' }),
    expect.objectContaining({ channel: 'B', roomId: '!B:local', you: 'owner-Codex-1' }),
  ]);
  await expect(client.read(10, '$m0')).rejects.toMatchObject({ code: 'channel_required' });
});
it('wait returns when its channel has news, consumes it, and delegates the channel away from hooks', async () => {
  const f = await multiClient();
  await Promise.all([f.join(0), f.join(1)]);
  const b = channelFiles(f.files, '!B:local');
  const waiting = client.read(10, undefined, 'B', { wait: 5 });
  await vi.waitFor(async () => expect(await readListeningMode(b)).toBe('mute'));
  f.controls[0]!.receive({ ...message('$for-A'), roomId: '!A:local' });
  f.controls[1]!.receive({ ...message('$for-B'), roomId: '!B:local' });
  await expect(waiting).resolves.toMatchObject({ you: 'owner-Codex-1', messages: [{ eventId: '$for-B' }] });
  expect((await unread(b)).entries).toEqual([]);
  expect((await unread(channelFiles(f.files, '!A:local'))).entries.map(entry => entry.eventId)).toEqual(['$for-A']);
  expect((await client.status()).channels).toEqual([
    expect.objectContaining({ channel: 'A', listeningMode: 'sync' }),
    expect.objectContaining({ channel: 'B', listeningMode: 'sync', delegated: true }),
  ]);
  expect(await readListeningMode(channelFiles(f.files, '!A:local'))).toBe('sync');
  f.controls[1]!.session.history = vi.fn(async () => ({ messages: [] }));
  const merged = await client.read(10);
  expect(merged.channels).toEqual([expect.objectContaining({ channel: 'A' }), { channel: 'B', roomId: '!B:local', delegated: true }]);
  expect(f.controls[1]!.session.history).not.toHaveBeenCalled();
});
it('wait times out empty and never wakes for an async channel', async () => {
  const f = await multiClient();
  await Promise.all([f.join(0), f.join(1)]);
  const a = channelFiles(f.files, '!A:local');
  await fs.writeFile(a.mode, JSON.stringify({ mode: 'async' }));
  f.controls[0]!.receive({ ...message('$quiet'), roomId: '!A:local' });
  await vi.waitFor(async () => expect((await unread(a)).entries).toHaveLength(1));
  expect(await client.read(10, undefined, 'A', { wait: 1 })).toEqual({ you: 'owner-Codex-0', messages: [] });
  expect((await unread(a)).entries).toHaveLength(1);
  await expect(client.read(10, undefined, undefined, { wait: 1 })).rejects.toMatchObject({ code: 'channel_required' });
});

it('wait drains queued messages in order without depending on a history request', async () => {
  const f = await multiClient();
  await f.join(0);
  const a = channelFiles(f.files, '!A:local');
  const control = f.controls[0]!;
  control.session.history = vi.fn(async () => { throw new Error('history unavailable'); });
  const ids = Array.from({ length: 101 }, (_, index) => `$queued-${index}`);
  for (const id of ids) control.receive({ ...message(id), roomId: '!A:local' });
  await vi.waitFor(async () => expect((await unread(a)).entries).toHaveLength(101));

  const first = await client.read(30, undefined, 'A', { wait: 1 });
  expect(first.messages.map(entry => entry.eventId)).toEqual(ids.slice(0, 100));
  expect((await unread(a)).entries.map(entry => entry.eventId)).toEqual(ids.slice(100));
  const second = await client.read(30, undefined, 'A', { wait: 1 });
  expect(second.messages.map(entry => entry.eventId)).toEqual(ids.slice(100));
  expect((await unread(a)).entries).toEqual([]);
  expect(control.session.history).not.toHaveBeenCalled();
});

it('leaves only the selected channel and rejects stale callbacks and credentials', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  expect(await client.leave('A')).toEqual({ left: 'A', channels: ['!B:local'] });
  expect(f.controls[0]!.session.stop).toHaveBeenCalledOnce();
  expect(f.controls[1]!.session.stop).not.toHaveBeenCalled();
  await expect(fs.stat(channelFiles(f.files, '!A:local').dir)).rejects.toMatchObject({ code: 'ENOENT' });
  f.controls[0]!.receive({ ...message('$stale'), roomId: '!A:local' });
  f.controls[0]!.ended();
  await expect(client.send('stale', 'A')).rejects.toMatchObject({ code: 'channel_unknown' });
  await client.send('only-B');
  expect(f.controls[1]!.session.send).toHaveBeenCalledWith('!B:local', 'only-B');
  expect((await client.status()).state).toBe('connected');
});

it('ends one removed session while another remains connected', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  f.controls[0]!.ended();
  await vi.waitFor(async () => expect((await client.status('A')).state).toBe('disconnected'));
  expect((await client.status('A')).detail).toBe('removed');
  expect((await client.status('B')).state).toBe('connected');
  expect((await client.status()).state).toBe('connected');
  await expect(client.send('removed', 'A')).rejects.toMatchObject({ code: 'not_connected' });
});

it('drops cross-room messages and cross-room or cross-agent mode commands', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  f.controls[0]!.receive({ ...message('$wrong-room'), roomId: '!B:local' });
  f.controls[0]!.mode({ ...modeCommand(), roomId: '!B:local', content: { v: 1, agent: f.controls[0]!.creds.userId, mode: 'async' } });
  f.controls[0]!.mode({ ...modeCommand(), roomId: '!A:local', content: { v: 1, agent: f.controls[1]!.creds.userId, mode: 'async' } });
  expect(await f.inbox(0)).toEqual([]); expect(await f.inbox(1)).toEqual([]);
  for (const room of ['!A:local', '!B:local']) expect(await readStateFile(channelFiles(f.files, room).dir, 'mode.json')).toEqual({ mode: 'sync' });
  f.controls[0]!.mode({ ...modeCommand(), roomId: '!A:local', content: { v: 1, agent: f.controls[0]!.creds.userId, mode: 'async' } });
  await vi.waitFor(async () => expect((await client.status('A')).listeningMode).toBe('async'));
  expect((await client.status('B')).listeningMode).toBe('sync');
});

it('coalesces same-link joins without duplicating entries and preserves one root secret', async () => {
  const f = await multiClient();
  await Promise.all([f.join(0), f.join(0), f.join(1)]);
  expect(f.api.requestJoin).toHaveBeenCalledTimes(2);
  const requests = f.api.requestJoin.mock.calls.map(([input]) => input);
  expect(requests[0]!.rejoinSecret).toBe(requests[1]!.rejoinSecret);
  expect((await client.status()).channels).toHaveLength(2);
  expect((await f.join(0)).state).toBe('connected');
  expect(f.api.requestJoin).toHaveBeenCalledTimes(2);
});

it('replaces credentials for the same room through another link without losing backlog', async () => {
  const f = await multiClient(['A']); await f.join(0);
  f.controls[0]!.receive({ ...message('$backlog'), roomId: '!A:local' }); await f.inbox(0);
  const freshCredentials = { ...f.controls[0]!.creds, accessToken: 'fresh' };
  f.api.pollJoin.mockResolvedValueOnce(freshCredentials);
  let freshReceive!: (message: SessionMessage) => void;
  const freshSession = { ...f.controls[0]!.session, stop: vi.fn(async () => {}),
    onMessage: vi.fn((callback: (message: SessionMessage) => void) => { freshReceive = callback; return () => {}; }) };
  f.start.mockResolvedValueOnce(freshSession);
  expect((await client.join('http://127.0.0.1:47830/join/replacement', 'Codex')).state).toBe('connected');
  expect(f.controls[0]!.session.stop).toHaveBeenCalledOnce();
  expect((await client.status()).channels).toHaveLength(1);
  expect(f.start).toHaveBeenLastCalledWith(freshCredentials, { checkRemoved: expect.any(Function) });
  f.controls[0]!.receive({ ...message('$stale-session'), roomId: '!A:local' });
  freshReceive({ ...message('$fresh-session'), roomId: '!A:local' });
  expect((await f.inbox(0)).map(item => item.eventId)).toEqual(['$backlog', '$fresh-session']);
  expect(freshSession.stop).not.toHaveBeenCalled();
});

it('reserves capacity across concurrent links and stops all sessions on close', async () => {
  const f = await multiClient(Array.from({ length: 17 }, (_, index) => `C${index}`));
  const results = await Promise.allSettled(Array.from({ length: 17 }, (_, index) => f.join(index)));
  expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(16);
  expect(results.find(item => item.status === 'rejected')).toMatchObject({ reason: { code: 'channel_limit' } });
  expect((await client.status()).channels).toHaveLength(16);
  await client.close();
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') expect(f.controls[index]!.session.stop).toHaveBeenCalledOnce();
    else expect(f.controls[index]!.session.stop).not.toHaveBeenCalled();
  });
  expect(await readStateFile(f.files.dir, 'status.json')).toMatchObject({ state: 'disconnected', detail: 'closed' });
});

it('migrates legacy backlog before clearing credentials and preserves it on restart and rejoin', async () => {
  const f = await multiClient(['A']);
  await ensureStateDir(f.files.dir);
  await writeStateFile(f.files.dir, 'session.json', f.controls[0]!.creds);
  await writeStateFile(f.files.dir, 'status.json', { state: 'connected', channelName: 'A', updatedAt: now().toISOString() });
  await appendInbox(f.files.dir, toInboxEntry({ ...message('$legacy'), roomId: '!A:local' }));
  await writeStateFile(f.files.dir, 'cursor.json', { lastDeliveredEventId: null, deliveredCount: 0 });
  const secret = 'S'.repeat(43);
  await writeStateFile(f.files.dir, 'rejoin.json', { secret });
  await f.join(0);
  expect((await f.inbox(0)).map(item => item.eventId)).toEqual(['$legacy']);
  expect((await client.status()).unread).toBe(1);
  expect(await readStateFile(channelFiles(f.files, '!A:local').dir, 'cursor.json')).toMatchObject({ deliveredCount: 0 });
  expect(await readStateFile(f.files.dir, 'session.json')).toBeNull();
  expect(f.api.requestJoin.mock.calls[0]![0].rejoinSecret).toBe(secret);
  await client.close();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now,
    joinApi: f.api, startSession: async () => f.controls[0]!.session });
  await client.status();
  expect(await readStateFile(channelFiles(f.files, '!A:local').dir, 'session.json')).toBeNull();
  await f.join(0);
  expect((await client.status()).unread).toBe(1);
  expect((await f.inbox(0)).map(item => item.eventId)).toEqual(['$legacy']);
  expect(f.api.requestJoin.mock.calls.at(-1)![0].rejoinSecret).toBe(secret);
});

it('rejoins an ended channel and persisted channels when all sixteen slots are occupied', async () => {
  const f = await multiClient(Array.from({ length: 16 }, (_, index) => `C${index}`));
  await Promise.all(f.controls.map((_, index) => f.join(index)));
  f.controls[0]!.ended();
  await vi.waitFor(async () => expect((await client.status('C0')).state).toBe('disconnected'));
  expect((await f.join(0)).state).toBe('connected');
  expect((await client.status()).channels).toHaveLength(16);
  await client.close();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api,
    startSession: async creds => f.controls.find(item => item.creds.roomId === creds.roomId)!.session });
  await Promise.all(f.controls.map((_, index) => f.join(index)));
  expect((await client.status()).channels).toHaveLength(16);
  expect((await client.status()).channels!.every(channel => channel.state === 'connected')).toBe(true);
});

it('keeps a failed leave selectable so removal can be retried', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  const remove = vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('disk failure'));
  try {
    await expect(client.leave('A')).rejects.toThrow('disk failure');
    expect((await client.status('A')).state).toBe('disconnected');
    expect((await client.status('B')).state).toBe('connected');
    expect(await client.leave('A')).toEqual({ left: 'A', channels: ['!B:local'] });
  } finally { remove.mockRestore(); }
});

it('close drains a concurrent leave and keeps the root closed marker', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  const stopping = deferred<void>();
  f.controls[0]!.session.stop.mockImplementationOnce(() => stopping.promise);
  const leaving = client.leave('A');
  await vi.waitFor(() => expect(f.controls[0]!.session.stop).toHaveBeenCalledOnce());
  let finished = false;
  const closing = client.close().then(() => { finished = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(finished).toBe(false);
  stopping.resolve();
  await Promise.all([leaving, closing]);
  expect(await readStateFile(f.files.dir, 'status.json')).toMatchObject({ state: 'disconnected', detail: 'closed' });
});

it('reports a removed hosted session as disconnected and rejects subsequent sends', async () => {
  let ended!: (reason: 'removed') => void;
  session.onEnded = vi.fn(callback => { ended = callback; return () => {}; });
  await connected(); ended('removed');
  await vi.waitFor(async () => expect(await client.status()).toMatchObject({ state: 'disconnected', detail: 'removed' }));
  await expect(client.send('after removal')).rejects.toMatchObject({ code: 'not_connected' });
  await expect(client.sendChannelEvent({ v: 1, kind: 'test', summary: 'after removal', body: 'after removal' })).rejects.toMatchObject({ code: 'not_connected' });
  expect(session.send).not.toHaveBeenCalled(); expect(session.sendChannelEvent).not.toHaveBeenCalled();
});


it('reports removal even when its encryption keys cannot be deleted', async () => {
  let ended!: (reason: 'removed') => void;
  session.onEnded = vi.fn(callback => { ended = callback; return () => {}; });
  await connected();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(session.stop).mockRejectedValueOnce(new Error('crypto_sync_stop_timeout'));
  vi.mocked(fs.readdir).mockRejectedValueOnce(new Error('EIO')); // wipeCryptoStore's first step
  try {
    ended('removed');
    await vi.waitFor(async () => expect(await client.status()).toMatchObject({ state: 'disconnected', detail: 'removed' }));
    expect(errors.mock.calls.filter(([text]) => text === 'khala: crypto_cleanup_failed')).toHaveLength(2);
  } finally { errors.mockRestore(); }
});

it.each([200, 404])('provides an authenticated removal probe and ignores unavailable status (%s)', async responseStatus => {
  const fetchStatus = vi.fn(async () => new Response(JSON.stringify({ removed: true }), { status: responseStatus }));
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now, startSession, joinApi, fetch: fetchStatus });
  await connected();
  const checkRemoved = startSession.mock.calls[0]![1]!.checkRemoved!;
  expect(await checkRemoved()).toBe(responseStatus === 200);
  const expectedUrl = new URL('https://khala.example/api/agent/session/status');
  expectedUrl.searchParams.set('userId', credentials.userId);
  expectedUrl.searchParams.set('roomId', credentials.roomId);
  expect(fetchStatus).toHaveBeenCalledWith(expectedUrl, expect.objectContaining({ headers: { authorization: 'Bearer SECRET' }, signal: expect.any(AbortSignal) }));
});

it('returns not_connected when authoritative removal ends a failed send', async () => {
  let ended!: (reason: 'removed') => void;
  session.onEnded = vi.fn(callback => { ended = callback; return () => {}; });
  await connected();
  vi.mocked(session.send).mockImplementation(async () => { ended('removed'); throw new Error('forbidden'); });
  await expect(client.send('hello')).rejects.toMatchObject({ code: 'not_connected' });
  await vi.waitFor(async () => expect(await client.status()).toMatchObject({ state: 'disconnected', detail: 'removed' }));
});


it.each([false, true])('legacy leave preserves root identity and other channels (collision=%s)', async collision => {
  await client.close();
  const files = filesForDir(dir);
  const other = channelFiles(files, '!other:s');
  await ensureStateDir(other.dir);
  await writeStateFile(other.dir, 'channel.json', { roomId: '!other:s', channelName: 'Other' });
  await fs.writeFile(other.inbox, 'other backlog\n');
  if (collision) {
    const nested = channelFiles(files, credentials.roomId);
    await ensureStateDir(nested.dir);
    await writeStateFile(nested.dir, 'channel.json', { roomId: credentials.roomId, channelName: 'Legacy' });
    await fs.writeFile(nested.inbox, 'nested backlog\n');
  }
  const secret = 'S'.repeat(43);
  await writeStateFile(dir, 'rejoin.json', { secret });
  await writeStateFile(dir, 'status.json', { channelName: 'Legacy' });
  await fs.writeFile(files.inbox, JSON.stringify({ roomId: credentials.roomId }) + '\n');
  await fs.writeFile(path.join(dir, 'activity.json'), JSON.stringify({ alive: true }));
  await fs.writeFile(path.join(dir, 'watcher.json'), JSON.stringify({ armed: true }));
  const savedJoin = { ...created, link: 'https://khala.example/join/pending9' };
  await writeJoinFile(files, savedJoin.link, savedJoin);
  // Model a concurrent legacy writer after migration, keeping both layouts discoverable.
  vi.mocked(migrateLegacy).mockResolvedValueOnce('none');
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now, startSession, joinApi });
  await client.leave('Legacy');
  expect(await readStateFile(dir, 'rejoin.json')).toEqual({ secret });
  expect(await readStateFile(dir, 'activity.json')).toEqual({ alive: true });
  expect(await readStateFile(dir, 'watcher.json')).toEqual({ armed: true });
  expect(await readJoinFile(files, savedJoin.link)).toMatchObject({ link: savedJoin.link });
  expect(await fs.readFile(other.inbox, 'utf8')).toBe('other backlog\n');
  if (collision) {
    await expect(fs.stat(channelFiles(files, credentials.roomId).dir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(files.inbox, 'utf8')).toContain(credentials.roomId);
  } else {
    await expect(fs.stat(files.inbox)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('migrates colliding legacy unread history before leave without deleting sibling state', async () => {
  const files = filesForDir(dir);
  const nested = channelFiles(files, credentials.roomId);
  const other = channelFiles(files, '!other:s');
  for (const [target, roomId, channelName] of [[nested, credentials.roomId, 'A'], [other, '!other:s', 'B']] as const) {
    await ensureStateDir(target.dir);
    await writeStateFile(target.dir, 'channel.json', { roomId, channelName });
  }
  for (const id of ['$old', '$overlap']) await appendInbox(nested.dir, toInboxEntry(message(id)));
  await writeStateFile(nested.dir, 'cursor.json', { lastDeliveredEventId: '$old', deliveredCount: 1 });
  await writeStateFile(nested.dir, 'mode.json', { mode: 'async' });
  for (const id of ['$root-read', '$overlap', '$new']) await appendInbox(dir, toInboxEntry(message(id)));
  await writeStateFile(dir, 'session.json', credentials);
  await writeStateFile(dir, 'cursor.json', { lastDeliveredEventId: '$root-read', deliveredCount: 1 });
  await writeStateFile(dir, 'mode.json', { mode: 'sync' });
  const secret = 'S'.repeat(43);
  await writeStateFile(dir, 'rejoin.json', { secret });
  const status = await client.status();
  expect(status.channels).toHaveLength(2);
  expect(status.channels).toEqual(expect.arrayContaining([expect.objectContaining({ channel: 'A', unread: 2, listeningMode: 'async' })]));
  expect((await fs.readFile(nested.inbox, 'utf8')).trim().split('\n').map(line => JSON.parse(line).eventId)).toEqual(['$old', '$overlap', '$new']);
  expect(await readStateFile(nested.dir, 'cursor.json')).toMatchObject({ deliveredCount: 1 });
  await client.leave('A');
  expect(await readStateFile(dir, 'rejoin.json')).toEqual({ secret });
  expect(await readStateFile(other.dir, 'channel.json')).toMatchObject({ roomId: '!other:s' });
});

it('preserves the own name in the first delivered frame after restart before reconnecting', async () => {
  vi.mocked(session.displayName).mockImplementation(user => user === credentials.userId ? 'Scout' : 'Maya');
  await connected();
  handler!(message('$before-restart'));
  await client.status();
  await client.close();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now, startSession, joinApi });
  await client.status();
  expect(await readStateFile(channelDir(), 'status.json')).toMatchObject({ state: 'disconnected', displayName: 'Scout' });
  let out = '';
  await deliver(JSON.stringify({ session_id: 'test', hook_event_name: 'UserPromptSubmit' }), ['--harness', 'codex'],
    { stdout: { write: text => { out += text; } }, stderr: { write: () => {} }, env: { XDG_STATE_HOME: root }, now });
  expect(JSON.parse(out).hookSpecificOutput.additionalContext).toContain('you="Scout"');
});

async function restartMulti(f: Awaited<ReturnType<typeof multiClient>>, env: NodeJS.ProcessEnv = { XDG_STATE_HOME: root }) {
  await client.close();
  f.api.requestJoin.mockClear(); f.api.pollJoin.mockClear(); f.start.mockClear();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env, now, joinApi: f.api, startSession: f.start });
  await client.resume!();
  await vi.waitFor(async () => {
    for (const control of f.controls) {
      const channel = channelFiles(f.files, control.creds.roomId).dir;
      const record = await readStateFile(channel, 'resume.json');
      if (record) expect(await readStateFile(channel, 'status.json')).not.toHaveProperty('detail', 'closed');
    }
  });
  await vi.waitFor(async () => expect((await client.status()).channels?.some(item => item.state === 'joining')).toBe(false));
}
it('restores two local channels independently without consuming their single-use links', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  await restartMulti(f);
  expect((await client.status()).channels?.map(item => item.state)).toEqual(['connected', 'connected']);
  expect(f.api.requestJoin).not.toHaveBeenCalled(); expect(f.api.pollJoin).not.toHaveBeenCalled();
  expect(f.start).toHaveBeenCalledTimes(2);
});
it('reconnects without a link after the process died in the first sync of a confirmed join (#1536)', async () => {
  const f = await multiClient();
  const [control] = f.controls;
  delete (control!.creds as AgentCredentials).transport;
  f.start.mockReturnValueOnce(new Promise<never>(() => {}));
  void f.join(0).catch(() => {});
  await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce(), 5_000);
  // A crash closes nothing, so the first client is left as it is.
  const crashed = client;
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  try {
    await expect(client.join(undefined, 'Codex')).resolves.toMatchObject({ state: 'connected' });
    expect(f.api.requestJoin).toHaveBeenLastCalledWith(expect.objectContaining({ roomId: control!.creds.roomId, rejoinSecret: expect.any(String) }), expect.anything());
  } finally { await crashed.close(); }
});
it('restores two hosted channels through fresh secret-confirmed joins without storing bearer credentials', async () => {
  const f = await multiClient();
  for (const control of f.controls) delete (control.creds as AgentCredentials).transport;
  await Promise.all([f.join(0), f.join(1)]);
  for (const control of f.controls) {
    const saved = await readStateFile<Record<string, unknown>>(channelFiles(f.files, control.creds.roomId).dir, 'resume.json');
    expect(saved).not.toHaveProperty('localCredentials'); expect(JSON.stringify(saved)).not.toContain('SECRET');
  }
  await restartMulti(f);
  expect(f.api.requestJoin).toHaveBeenCalledTimes(2); expect(f.api.pollJoin).toHaveBeenCalledTimes(2);
  expect((await client.status()).channels?.map(item => item.state)).toEqual(['connected', 'connected']);
});
it.each(['local', 'hosted'] as const)('reports connected on the first status after awaiting %s restore', async transport => {
  const f = await multiClient();
  if (transport === 'hosted') for (const control of f.controls) delete (control.creds as AgentCredentials).transport;
  await Promise.all([f.join(0), f.join(1)]);
  await client.close();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  await client.resume!();
  expect((await client.status()).channels?.map(item => item.state)).toEqual(['connected', 'connected']);
});
it.each(['request', 'membership'] as const)('keeps healthy channel tools available while a hosted restore %s never settles and bounds status waiting', async stalled => {
  const f = await multiClient(['A', 'B', 'C']);
  delete (f.controls[0]!.creds as AgentCredentials).transport;
  await Promise.all([f.join(0), f.join(1)]);
  await client.close();
  f.api.requestJoin.mockImplementation(async input => {
    if (stalled === 'request' && input.link.endsWith('/0')) return new Promise(() => {});
    return { ...created, joinId: input.link, autoConfirmed: true as const };
  });
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  if (stalled === 'membership') f.controls[0]!.session.join = vi.fn(() => new Promise<void>(() => {}));
  // Resume registers each restoration without waiting for the unavailable host.
  await client.resume!();
  expect(await client.status('B')).toMatchObject({ state: 'connected' });
  await expect(client.read(20, undefined, 'B')).resolves.toMatchObject({ messages: [] });
  await expect(f.join(2)).resolves.toMatchObject({ state: 'connected' });
  // The selected unavailable restore is still joining after the status deadline.
  const started = performance.now();
  expect(await client.status('A')).toMatchObject({ state: 'joining' });
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(await client.status('B')).toMatchObject({ state: 'connected' });
});
it('leaving one channel only restores the other on the next startup', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  await client.leave('A'); await restartMulti(f);
  expect((await client.status()).channels).toEqual([expect.objectContaining({ channel: 'B', state: 'connected' })]);
  expect(f.start).toHaveBeenCalledTimes(1);
});
it('does not restore owner-removed channels', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  f.controls[0]!.ended();
  await vi.waitFor(async () => expect(await readStateFile(channelFiles(f.files, '!A:local').dir, 'resume.json')).toBeNull());
  await restartMulti(f); expect(f.start).toHaveBeenCalledTimes(1);
});
it.each(['missing', 'invalid', 'changed'])('does not restore with a %s rejoin secret', async kind => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]); await client.close();
  if (kind === 'missing') await fs.rm(path.join(f.files.dir, 'rejoin.json'));
  else await writeStateFile(f.files.dir, 'rejoin.json', { secret: kind === 'invalid' ? 'short' : 'z'.repeat(43) });
  await restartMulti(f); expect(f.start).not.toHaveBeenCalled(); expect(f.api.requestJoin).not.toHaveBeenCalled();
});
it('keeps authorization from another workspace for a bare join but does not auto-restore it', async () => {
  const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
  await client.close(); f.start.mockClear();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root, PWD: path.join(root, 'other-workspace') }, now, joinApi: f.api, startSession: f.start });
  await client.resume!();
  expect(f.start).not.toHaveBeenCalled();
  for (const control of f.controls) expect(await readStateFile(channelFiles(f.files, control.creds.roomId).dir, 'resume.json')).not.toBeNull();
  await expect(client.join(undefined, 'Codex')).resolves.toMatchObject({ state: 'connected' });
  expect(f.start).toHaveBeenCalledTimes(2);
});
it('keeps hosted restoration non-terminal when old control needs owner approval', async () => {
  const f = await multiClient(['A']); delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); (f.api.requestJoin as Mock<typeof requestJoin>).mockResolvedValue(created);
  await restartMulti(f); expect(f.api.pollJoin).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
  expect(await readStateFile(channelFiles(f.files, '!A:local').dir, 'resume.json')).not.toBeNull();
  expect(await client.status('A')).toMatchObject({ state: 'disconnected', detail: 'rejoin_needed' });
  expect(await readJoinFile(f.files, 'http://127.0.0.1:47830/join/0')).toBeNull();
  (f.api.requestJoin as Mock<typeof requestJoin>).mockResolvedValue({ ...created, joinId: 'http://127.0.0.1:47830/join/0' });
  expect(await f.join(0)).toEqual({ state: 'awaiting_confirmation', confirmUrl: created.confirmUrl });
  await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'connected' }));
});
it('retains authorization after transient hosted restoration failures and retries next startup', async () => {
  const f = await multiClient(['A']); delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); f.api.requestJoin.mockRejectedValueOnce(new KhalaClientError('internal_error', 'network'));
  await restartMulti(f); expect(f.start).not.toHaveBeenCalled();
  expect(await readStateFile(channelFiles(f.files, '!A:local').dir, 'resume.json')).not.toBeNull();
  await restartMulti(f); await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1));
});
it('cancels a pending restoration request during shutdown', async () => {
  const f = await multiClient(['A']); delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); await client.close(); f.api.requestJoin.mockImplementation(() => new Promise(() => {}));
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  const restoration = client.resume!();
  await vi.waitFor(() => expect(f.api.requestJoin).toHaveBeenCalledTimes(2));
  await client.close(); await restoration;
  expect((await client.status()).detail).toBe('closed');
});

it('preserves per-channel name metadata during startup and transient hosted failure', async () => {
  const f = await multiClient(['A']); delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); await client.close();
  const pending = deferred<Awaited<ReturnType<typeof requestJoin>>>();
  (f.api.requestJoin as Mock<typeof requestJoin>).mockImplementation(() => pending.promise);
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  const restoration = client.resume!();
  const directory = channelFiles(f.files, '!A:local').dir;
  await vi.waitFor(async () => expect(await readStateFile(directory, 'status.json')).toMatchObject({ state: 'joining', channelName: 'A', displayName: 'owner-Codex-0' }));
  // Joining status is written before the request starts; wait until the client
  // has attached its request handler before rejecting the deferred response.
  await vi.waitFor(() => expect(f.api.requestJoin).toHaveBeenCalledTimes(2));
  pending.reject(new KhalaClientError('internal_error', 'network'));
  await restoration;
  await vi.waitFor(async () => expect(await readStateFile(directory, 'status.json')).toMatchObject({ state: 'disconnected', detail: 'network', channelName: 'A', displayName: 'owner-Codex-0' }));
});
it('delivers restored-channel wake entries without a tool call', async () => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  const wake = vi.fn();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start, onInboxAppend: wake });
  await client.resume!();
  await vi.waitFor(() => expect(f.controls[0]!.session.join).toHaveBeenCalledTimes(2));
  f.controls[0]!.receive({ ...message('$restored-wake'), roomId: '!A:local' });
  await vi.waitFor(() => expect(wake).toHaveBeenCalledWith(expect.objectContaining({ eventId: '$restored-wake' })));
});

it('backfills paginated gap mentions before live traffic, dedupes, and keeps the original join boundary', async () => {
  const f = await multiClient(['A']); delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0);
  const control = f.controls[0]!;
  const restoreAndWait = async () => {
    const joined = deferred<void>();
    vi.mocked(control.session.roomName).mockImplementationOnce(() => { joined.resolve(); return 'A'; });
    await client.resume!();
    // Once roomName is read, status awaits the joined attempt's complete task.
    await joined.promise;
    expect((await client.status()).state).toBe('connected');
  };
  const gap = (id: string, ts = now().getTime() + 1000) => ({ ...message(id), roomId: control.creds.roomId, ts, body: `@owner-Codex-0 ${id}` });
  control.receive(gap('$seen', now().getTime()));
  await client.status();
  await client.close();
  const history = vi.mocked(control.session.history);
  history.mockImplementation(async (_room, _limit, before) => {
    if (!before) {
      control.receive(gap('$live'));
      return { messages: [gap('$gap2'), gap('$live')], nextBefore: '$gap2' };
    }
    return { messages: [gap('$prejoin', now().getTime() - 1), gap('$seen', now().getTime()), gap('$gap1'), { ...gap('$own'), sender: control.creds.userId }], nextBefore: '$prejoin' };
  });
  const wake = vi.fn();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now: () => new Date(now().getTime() + 10_000), joinApi: f.api, startSession: f.start, onInboxAppend: wake });
  await restoreAndWait();
  expect(f.start).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ restoreStopAtEventId: '$seen' }));
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(['$seen', '$gap1', '$gap2', '$live']);
  expect((await client.status()).unread).toBe(4);
  expect(wake.mock.calls.map(([entry]) => entry.eventId)).toEqual(['$gap1', '$gap2', '$live']);
  expect(history).toHaveBeenCalledTimes(2);
  expect(await readStateFile(channelFiles(f.files, control.creds.roomId).dir, 'channel.json')).toMatchObject({ originalJoinedAt: now().toISOString(), joinedAt: new Date(now().getTime() + 10_000).toISOString() });
  await client.close();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now: () => new Date(now().getTime() + 20_000), joinApi: f.api, startSession: f.start, onInboxAppend: wake });
  await restoreAndWait();
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(['$seen', '$gap1', '$gap2', '$live']);
  expect(wake).toHaveBeenCalledTimes(3);
  expect(await readStateFile(channelFiles(f.files, control.creds.roomId).dir, 'channel.json')).toMatchObject({ originalJoinedAt: now().toISOString(), joinedAt: new Date(now().getTime() + 20_000).toISOString() });
});

it('backfills a restored channel with an empty inbox but excludes pre-join messages', async () => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  const control = f.controls[0]!;
  // Older versions have only joinedAt; migrate that boundary on restore.
  await writeStateFile(channelFiles(f.files, control.creds.roomId).dir, 'channel.json', { roomId: control.creds.roomId, joinedAt: now().toISOString() });
  vi.mocked(control.session.history).mockResolvedValue({ messages: [
    { ...message('$prejoin'), roomId: control.creds.roomId, ts: now().getTime() - 1 },
    { ...message('$gap'), roomId: control.creds.roomId, ts: now().getTime() + 1 },
  ] });
  await restartMulti(f);
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(['$gap']);
});

it('continues restore pagination through an empty projected page', async () => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  const control = f.controls[0]!;
  vi.mocked(control.session.history).mockResolvedValueOnce({ messages: [], nextBefore: '$state' })
    .mockResolvedValueOnce({ messages: [{ ...message('$gap'), roomId: control.creds.roomId, ts: now().getTime() + 1 }] });
  await restartMulti(f);
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(['$gap']);
  expect(control.session.history).toHaveBeenLastCalledWith(control.creds.roomId, 100, '$state', { includeUnavailable: false });
});

it('requests confirmed history on restore and wakes only for the decrypted gap message', async () => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  const control = f.controls[0]!;
  const wake = vi.fn();
  const gap = { ...message('$gap'), roomId: control.creds.roomId, ts: now().getTime() + 1 };
  vi.mocked(control.session.history).mockImplementation(async (_room, _limit, before, options) => {
    // The transport cannot identify the encrypted mode command or agent event.
    expect(options).toEqual({ includeUnavailable: false });
    return before ? { messages: [gap] } : { messages: [], nextBefore: '$encrypted-mode' };
  });
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start, onInboxAppend: wake });
  await client.resume!();
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(['$gap']);
  expect((await client.status()).unread).toBe(1);
  expect(wake.mock.calls.map(([entry]) => entry.eventId)).toEqual(['$gap']);
});

it.each(['tail', 'cutoff'])('stops restored encrypted history at its raw %s boundary', async boundary => {
  const f = await multiClient(['A']); await f.join(0);
  const control = f.controls[0]!;
  if (boundary === 'tail') { control.receive({ ...message('$tail'), roomId: control.creds.roomId }); await client.status(); }
  await client.close();
  const wake = vi.fn();
  vi.mocked(control.session.history).mockResolvedValue({ messages: [], nextBefore: '$older',
    ...(boundary === 'tail' ? { reachedBoundary: true, oldestTs: now().getTime() } : { oldestTs: now().getTime() - 1 }) });
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start, onInboxAppend: wake });
  await client.resume!();
  await vi.waitFor(async () => expect((await client.status()).state).toBe('connected'));
  expect(control.session.history).toHaveBeenCalledExactlyOnceWith(control.creds.roomId, 100, undefined, { includeUnavailable: false, ...(boundary === 'tail' ? { stopAtEventId: '$tail' } : {}) });
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(boundary === 'tail' ? ['$tail'] : []);
  expect((await client.status()).unread).toBe(boundary === 'tail' ? 1 : 0);
  expect(wake).not.toHaveBeenCalled();
});

it.each([false, true])('caps restore history and preserves chronological intake (boundary on last page: %s)', async reachedBoundary => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  const control = f.controls[0]!;
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  let pages = 0;
  const gap = (id: string, ts: number) => ({ ...message(id), roomId: control.creds.roomId, ts: now().getTime() + ts });
  vi.mocked(control.session.history).mockImplementation(async () => {
    pages++;
    if (pages === 1) control.receive(gap('$live', 30));
    return { messages: [gap(`$page-${pages}`, 21 - pages)], nextBefore: `$older-${pages}`,
      ...(reachedBoundary && pages === 20 ? { reachedBoundary: true } : {}) };
  });
  try {
    await restartMulti(f);
    expect(pages).toBe(20);
    expect((await client.status()).state).toBe('connected');
    expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual([
      ...Array.from({ length: 20 }, (_, i) => `$page-${20 - i}`), '$live',
    ]);
    if (reachedBoundary) expect(stderr).not.toHaveBeenCalled();
    else expect(stderr).toHaveBeenCalledExactlyOnceWith('restore_catchup_truncated pages=20\n');
  } finally { stderr.mockRestore(); }
});

it('reuses transport join recovery without a second history walk and replays owner modes', async () => {
  const f = await multiClient(['A']); delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); await client.close();
  const control = f.controls[0]!;
  Object.assign(control.session, { recoversOnJoin: true });
  vi.mocked(control.session.join).mockImplementation(async () => {
    control.mode({ ...modeCommand(), roomId: control.creds.roomId, ts: now().getTime() + 1,
      content: { v: 1, agent: control.creds.userId, mode: 'async' } });
    control.receive({ ...message('$decrypted-gap'), roomId: control.creds.roomId, ts: now().getTime() + 2 });
  });
  await restartMulti(f);
  expect(control.session.history).not.toHaveBeenCalled();
  expect((await f.inbox(0)).map(entry => entry.eventId)).toEqual(['$decrypted-gap']);
  expect(await readStateFile(channelFiles(f.files, control.creds.roomId).dir, 'mode.json')).toMatchObject({ mode: 'async', eventId: '$mode' });
});

it('keeps restore disconnected when catch-up fails rather than claiming a complete inbox', async () => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  vi.mocked(f.controls[0]!.session.history).mockRejectedValue(new Error('history unavailable'));
  await restartMulti(f);
  expect((await client.status()).state).toBe('disconnected');
  expect(await readStateFile(channelFiles(f.files, f.controls[0]!.creds.roomId).dir, 'resume.json')).not.toBeNull();
});

it('leaves a channel while restoration is requesting authorization without recreating its directory', async () => {
  const f = await multiClient(['A']); delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); await client.close();
  const pending = deferred<Awaited<ReturnType<typeof requestJoin>>>();
  (f.api.requestJoin as Mock<typeof requestJoin>).mockImplementation(() => pending.promise);
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  const restoration = client.resume!();
  await vi.waitFor(() => expect(f.api.requestJoin).toHaveBeenCalledTimes(2));
  await client.leave('A'); pending.resolve({ ...created, autoConfirmed: true });
  await client.close(); await restoration;
  await expect(fs.stat(channelFiles(f.files, '!A:local').dir)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('rejoins a local channel through its saved authorization after helper token expiry', async () => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  f.api.requestJoin.mockClear();
  vi.mocked(f.controls[0]!.session.waitForInvite).mockRejectedValueOnce(Object.assign(new Error('helper rejected credentials'), { status: 401 }));
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  await client.resume!();
  const directory = channelFiles(f.files, '!A:local').dir;
  await vi.waitFor(() => expect(f.api.requestJoin).toHaveBeenCalledOnce(), { timeout: 5000 });
  await vi.waitFor(async () => expect(await readStateFile(directory, 'status.json')).toMatchObject({ state: 'connected', detail: 'crypto_reset' }));
  expect(f.api.requestJoin).toHaveBeenCalledOnce();
  expect(f.api.requestJoin).toHaveBeenCalledWith(expect.objectContaining({ roomId: '!A:local', rejoinSecret: expect.any(String) }), expect.anything());
  const actualSecret = (await readStateFile<{secret: string}>(f.files.dir, 'rejoin.json'))!.secret;
  expect(JSON.stringify(await readStateFile(directory, 'status.json'))).not.toContain(actualSecret);
  expect(JSON.stringify(await readStateFile(f.files.dir, 'status.json'))).not.toContain(actualSecret);
});
it.each([[403, 'removed'], [404, 'channel_deleted']] as const)('forgets local restoration after terminal helper response %i', async (status, detail) => {
  const f = await multiClient(['A']); await f.join(0); await client.close();
  vi.mocked(f.controls[0]!.session.waitForInvite).mockRejectedValueOnce(Object.assign(new Error('helper rejected credentials'), { status }));
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start });
  await client.resume!();
  const directory = channelFiles(f.files, '!A:local').dir;
  await vi.waitFor(async () => expect(await readStateFile(directory, 'status.json')).toMatchObject({ state: 'disconnected', detail }));
  expect(await readStateFile(directory, 'resume.json')).toBeNull();
});

it('keeps an MCP-only client Async and returns its current identity', async () => {
  await client.close();
  vi.mocked(session.displayName).mockReturnValue('kevin-Agent');
  client = createKhalaAgentClient({ harness: 'cline', sessionId: 'test', env: { XDG_STATE_HOME: root }, now, startSession, joinApi });
  expect((await client.status()).listeningMode).toBe('async');
  await connected();
  expect(await client.status()).toMatchObject({ you: 'kevin-Agent', displayName: 'kevin-Agent', listeningMode: 'async',
    channels: [expect.objectContaining({ you: 'kevin-Agent', listeningMode: 'async' })] });
  expect(session.publishListeningMode).toHaveBeenCalledWith(credentials.roomId, 'async', expect.any(AbortSignal));
  modeHandler!(modeCommand({ v: 1, agent: credentials.userId, mode: 'sync' }));
  expect((await client.status()).listeningMode).toBe('async');
  expect((await client.read(10)).you).toBe('kevin-Agent');
});

it('refreshes connected heartbeats every 15 seconds and stops on close', async () => {
  let timestamp = now().getTime();
  await client.close();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'test', env: { XDG_STATE_HOME: root }, now: () => new Date(timestamp), startSession, joinApi });
  await connected();
  try {
    timestamp += 15_000;
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(async () => expect(await statusFile()).toMatchObject({ heartbeatAt: new Date(timestamp).toISOString() }));
    expect(await readStateFile(channelDir(), 'status.json')).toMatchObject({ heartbeatAt: new Date(timestamp).toISOString() });
    await client.close();
    timestamp += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await statusFile()).toMatchObject({ state: 'disconnected', detail: 'closed' });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('ignores duplicate and older owner mode commands replayed from the saved sync', async () => {
  await connected(); modeHandler!(modeCommand()); await client.status();
  vi.mocked(session.publishListeningMode).mockClear();
  modeHandler!(modeCommand());
  modeHandler!({ ...modeCommand({ v: 1, agent: credentials.userId, mode: 'sync' }), eventId: '$old-mode', ts: now().getTime() - 1 });
  expect((await client.status()).listeningMode).toBe('async');
  expect(session.publishListeningMode).not.toHaveBeenCalled();
});


it.each(['missing', 'invalid', 'changed', 'offline', 'server-error', 'revoked'])('logs out and wipes saved crypto when %s resume authorization is discarded', async kind => {
  vi.resetModules();
  const f = await multiClient(['A']);
  delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); await client.close();
  const channelDir = channelFiles(f.files, f.controls[0]!.creds.roomId).dir;
  await fs.writeFile(path.join(channelDir, 'crypto.json'), JSON.stringify(f.controls[0]!.creds), { mode: 0o600 });
  if (kind === 'missing') await fs.rm(path.join(f.files.dir, 'rejoin.json'));
  else await writeStateFile(f.files.dir, 'rejoin.json', { secret: kind === 'invalid' ? 'short' : 'z'.repeat(43) });
  const fetcher = vi.fn<typeof fetch>(async () => {
    if (kind === 'offline') throw new Error('offline');
    return Response.json({}, { status: kind === 'server-error' ? 503 : kind === 'revoked' ? 401 : 200 });
  });
  f.api.requestJoin.mockClear(); f.start.mockClear();
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi',
    env: { XDG_STATE_HOME: root },
    now, joinApi: f.api, startSession: f.start, fetch: fetcher });
  await client.resume!();
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${credentials.homeserver}/_matrix/client/v3/logout`,
    expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ authorization: `Bearer ${credentials.accessToken}` }) }));
  expect(await readStateFile(channelDir, 'crypto.json')).toBeNull();
  expect(await readStateFile(channelDir, 'resume.json')).toBeNull();
  expect(f.api.requestJoin).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled();
  vi.resetModules();
});

it('logs out the old device before starting a replacement after a corrupt store reset', async () => {
  vi.resetModules();
  const cryptoStore = await import('./matrix/crypto-store');
  const f = await multiClient(['A']);
  delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); await client.close();
  const channelDir = channelFiles(f.files, f.controls[0]!.creds.roomId).dir;
  const old = { ...f.controls[0]!.creds, deviceId: 'OLD', accessToken: 'old-token' };
  await fs.writeFile(path.join(channelDir, 'crypto.json'), JSON.stringify(old), { mode: 0o600 });
  await fs.writeFile(path.join(channelDir, 'crypto.sqlite'), 'corrupt sqlite', { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async input => String(input).endsWith('/whoami')
    ? Response.json({ user_id: old.userId, device_id: old.deviceId }) : Response.json({}));
  f.start.mockClear();
  f.start.mockImplementation(async creds => {
    if (creds.deviceId === 'OLD') {
      await cryptoStore.openCryptoStore(channelDir, path.join(root, 'khala'), creds);
      throw new Error('expected corrupt store');
    }
    expect(fetcher).toHaveBeenCalledWith(`${old.homeserver}/_matrix/client/v3/logout`,
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ authorization: 'Bearer old-token' }) }));
    expect(await readStateFile(channelDir, 'crypto.json')).toBeNull();
    return f.controls[0]!.session;
  });
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now,
    joinApi: f.api, startSession: f.start, fetch: fetcher });
  await client.resume!();
  await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'connected', detail: 'crypto_reset' }));
  expect(f.start.mock.calls.map(([creds]) => creds.deviceId)).toEqual(['OLD', credentials.deviceId]);
  vi.resetModules();
});

describe('reconnecting with the saved login', () => {
  /** A hosted channel joined earlier, its session closed, and every invite and stored approval since gone. */
  async function savedChannel(server: { rooms?: string[]; removed?: boolean; whoami?: () => number }) {
    const f = await multiClient(['A']);
    const control = f.controls[0]!;
    delete (control.creds as AgentCredentials).transport;
    await f.join(0); await client.close();
    const dir = channelFiles(f.files, control.creds.roomId).dir;
    await fs.writeFile(path.join(dir, 'crypto.json'), JSON.stringify(control.creds), { mode: 0o600 });
    const fetcher = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.endsWith('/whoami')) return Response.json({ user_id: control.creds.userId, device_id: control.creds.deviceId }, { status: server.whoami?.() ?? 200 });
      if (url.endsWith('/joined_rooms')) return Response.json({ joined_rooms: server.rooms ?? [control.creds.roomId] });
      if (url.includes('/api/agent/session/status')) return Response.json({ removed: server.removed ?? false });
      return Response.json({});
    });
    f.api.requestJoin.mockReset().mockRejectedValue(new KhalaClientError('link_unavailable', 'reinvite_needed'));
    f.api.pollJoin.mockClear(); f.api.reportReady.mockClear(); f.start.mockClear();
    client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now, joinApi: f.api, startSession: f.start, fetch: fetcher });
    return { ...f, control, dir, fetcher };
  }
  it('needs no invite, approval or join request', async () => {
    const f = await savedChannel({});
    await client.resume!();
    await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'connected' }));
    expect(f.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ accessToken: f.control.creds.accessToken, deviceId: f.control.creds.deviceId, roomId: f.control.creds.roomId }), expect.anything());
    for (const call of [f.api.requestJoin, f.api.pollJoin, f.api.reportReady]) expect(call).not.toHaveBeenCalled();
    expect(JSON.stringify(await readStateFile(f.dir, 'resume.json'))).not.toContain(f.control.creds.accessToken);
  });
  it.each([['its owner removed it', { removed: true }], ['it is no longer in the room', { rooms: [] }]] as [string, { rooms?: string[]; removed?: boolean }][])('asks the server instead when %s', async (_case, server) => {
    const f = await savedChannel(server);
    await client.resume!();
    await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'disconnected', detail: 'reinvite_needed' }));
    expect(f.api.requestJoin).toHaveBeenCalledOnce(); expect(f.start).not.toHaveBeenCalled();
  });
  it('logs in again under the saved approval when the server refuses the login mid-session', async () => {
    const f = await savedChannel({});
    let ended!: (reason: 'unauthorized') => void;
    Object.assign(f.control.session, { onEnded: (callback: typeof ended) => { ended = callback; return () => {}; } });
    await client.resume!();
    await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'connected' }));
    f.api.requestJoin.mockImplementation(async input => ({ ...created, joinId: input.link, autoConfirmed: true as const }));
    await fs.rm(path.join(f.dir, 'crypto.json')); // The ended session wipes its own keys.
    ended('unauthorized');
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'connected' }));
    expect(f.api.requestJoin).toHaveBeenCalledOnce();
  });
  it('tries again by itself after a failure that can pass, and not after close', async () => {
    let status = 503;
    const f = await savedChannel({ whoami: () => status });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await client.resume!();
    await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'disconnected', detail: 'link_unavailable' }));
    const retry = await vi.waitFor(() => { const found = timers.mock.calls.find(([, delay]) => delay === 60_000); expect(found).toBeDefined(); return found![0] as () => void; });
    timers.mockRestore();
    status = 200; retry();
    await vi.waitFor(async () => expect(await client.status('A')).toMatchObject({ state: 'connected' }));
    expect(f.start).toHaveBeenCalledOnce();
    await client.close(); retry();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(f.start).toHaveBeenCalledOnce();
  });
});

it('resets a revoked token and restores from the saved rejoin authorization', async () => {
  const f = await multiClient(['A']);
  delete (f.controls[0]!.creds as AgentCredentials).transport;
  await f.join(0); await client.close();
  const previousRejoinSecret = (await readStateFile<{ secret: string }>(f.files.dir, 'rejoin.json'))!.secret;
  const rotatedRejoinSecret = 'R'.repeat(43);
  const channelDir = channelFiles(f.files, f.controls[0]!.creds.roomId).dir;
  expect(await readStateFile(channelDir, 'resume.json')).not.toHaveProperty('localCredentials');
  await fs.writeFile(path.join(channelDir, 'crypto.json'), JSON.stringify(f.controls[0]!.creds), { mode: 0o600 });
  f.api.requestJoin.mockClear();
  f.api.requestJoin.mockResolvedValueOnce({ ...created, autoConfirmed: true, rejoinSecret: rotatedRejoinSecret } as Awaited<ReturnType<typeof f.api.requestJoin>>);
  f.api.pollJoin.mockResolvedValueOnce(f.controls[0]!.creds);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now,
    joinApi: f.api, startSession: f.start, fetch: vi.fn(async () => Response.json({ errcode: 'M_UNKNOWN_TOKEN' }, { status: 401 })) });
  await client.resume!();
  await vi.waitFor(() => expect(f.api.requestJoin).toHaveBeenCalledOnce(), { timeout: 5000 });
  await vi.waitFor(async () => expect((await client.status()).channels?.[0]?.state).not.toBe('joining'));
  expect((await client.status()).channels?.[0]).toMatchObject({ state: 'connected', agentUserId: f.controls[0]!.creds.userId, detail: 'crypto_reset' });
  expect(f.api.requestJoin).toHaveBeenCalledOnce();
  expect(await readStateFile(channelDir, 'crypto.json')).toBeNull();
  expect(await readStateFile(channelDir, 'resume.json')).not.toBeNull();
  expect(await readStateFile(f.files.dir, 'rejoin.json')).not.toBeNull();
  expect(await readStateFile(f.files.dir, 'rejoin.json')).toEqual({ secret: rotatedRejoinSecret });
  const logs = JSON.stringify({ stderr: stderr.mock.calls, stdout: stdout.mock.calls });
  expect(logs).not.toContain(previousRejoinSecret);
  expect(logs).not.toContain(rotatedRejoinSecret);
  stderr.mockRestore(); stdout.mockRestore();
});

it.each(['reject', 'timeout'] as const)('retries a replayed mode command after publish %s without checkpointing it', async failure => {
  await connected();
  if (failure === 'reject') vi.mocked(session.publishListeningMode).mockRejectedValueOnce(new Error('offline'));
  else { vi.useFakeTimers(); vi.mocked(session.publishListeningMode).mockImplementationOnce(() => new Promise(() => {})); }
  try {
    modeHandler!(modeCommand());
    if (failure === 'timeout') {
      await vi.waitFor(() => expect(session.publishListeningMode).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5000);
    }
    await client.status();
    expect(await readStateFile(channelDir(), 'mode.json')).toMatchObject({ eventId: '$mode', pendingPublish: true });
    modeHandler!(modeCommand());
    expect((await client.status()).listeningMode).toBe('async');
    expect(await readStateFile(channelDir(), 'mode.json')).toMatchObject({ eventId: '$mode', mode: 'async' });
    expect(await readStateFile(channelDir(), 'mode.json')).not.toHaveProperty('pendingPublish');
  } finally { vi.useRealTimers(); }
});


it.each(['ended', 'join-failed'] as const)('closes the session before wiping credentials when resume is discarded after %s', async kind => {
  vi.resetModules();
  const f = await multiClient(['A']);
  const control = f.controls[0]!;
  delete (control.creds as AgentCredentials).transport;
  await client.close();
  const savedDir = channelFiles(f.files, control.creds.roomId).dir;
  let stopped = false;
  control.session.stop.mockImplementation(async () => { stopped = true; });
  const fetcher = vi.fn<typeof fetch>(async () => {
    expect(stopped).toBe(true);
    return Response.json({});
  });
  client = createKhalaAgentClient({ harness: 'codex', sessionId: 'multi', env: { XDG_STATE_HOME: root }, now,
    joinApi: f.api, startSession: f.start, fetch: fetcher });
  if (kind === 'join-failed') {
    vi.mocked(control.session.join).mockImplementation(async () => {
      await fs.writeFile(path.join(savedDir, 'crypto.json'), JSON.stringify(control.creds), { mode: 0o600 });
      await writeStateFile(savedDir, 'resume.json', { roomId: control.creds.roomId });
      throw new KhalaClientError('not_connected', 'removed');
    });
    await expect(f.join(0)).rejects.toMatchObject({ message: 'removed' });
  } else {
    await f.join(0);
    await fs.writeFile(path.join(savedDir, 'crypto.json'), JSON.stringify(control.creds), { mode: 0o600 });
    control.ended();
  }
  await vi.waitFor(async () => expect((await client.status()).channels?.[0]).toMatchObject({ state: 'disconnected', detail: 'removed' }));
  expect(await readStateFile(savedDir, 'crypto.json')).toBeNull();
  expect(await readStateFile(savedDir, 'resume.json')).toBeNull();
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${control.creds.homeserver}/_matrix/client/v3/logout`,
    expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ authorization: `Bearer ${control.creds.accessToken}` }) }));
});

describe('coordination events', () => {
  const coord = (eventId: string, kind: string, data: Record<string, unknown>, sender = '@khala_abc:s'): SessionMessage => {
    const encoded = encodeChannelEvent({ kind, data, ...(kind === 'approval_request' ? { summary: 'Deploy it' } : {}) });
    if (!encoded.ok) throw new Error('invalid fixture');
    return { eventId, sender, roomId: credentials.roomId, ts: now().getTime(), type: 'com.khala.event.v1', body: '', content: encoded.value };
  };
  beforeEach(() => { vi.mocked(session.displayName).mockImplementation(id => id === '@khala_abc:s' ? 'Maya' : id === credentials.userId ? 'Codex' : undefined); });
  it('filters reads and returns folded handoffs, claims and notes', async () => {
    await connected();
    vi.mocked(session.history).mockResolvedValue({ messages: [
      message('$hi'), { ...message('$ping'), body: '@Codex ping' }, coord('$c1', 'claim', { key: 'AIUR-1' }),
      coord('$h1', 'handoff', { ticket: 'AIUR-2', from: 'Maya', to: 'Codex', reason: 'yours now', state: 'in_review' }),
      coord('$n1', 'note', { key: 'freeze', value: 'no merges' }),
    ] });
    const read = await client.read(10, undefined, undefined, { mentionsOnly: true, include: ['state'] });
    expect(read.messages.map(entry => entry.eventId)).toEqual(['$ping', '$h1']);
    expect(read.activeClaims).toEqual([{ key: 'AIUR-1', by: 'Maya', sender: '@khala_abc:s', at: now().toISOString() }]);
    expect(read.openHandoffs).toMatchObject([{ ticket: 'AIUR-2', to: 'Codex' }]);
    expect(read.notes).toEqual({ freeze: 'no merges' });
    expect((await client.read(1, undefined, undefined, { kinds: ['claim', 'note'] })).messages.map(entry => entry.eventId)).toEqual(['$n1']);
    expect((await client.read(10, undefined, undefined, { kinds: ['message'] })).messages.map(entry => entry.eventId)).toEqual(['$hi', '$ping']);
  });
  it('folds state only on request, and refolds incrementally from fold.json', async () => {
    await connected();
    const older = Array.from({ length: 100 }, (_, i) => message(`$m${i}`));
    vi.mocked(session.history).mockImplementation(async (_room, limit, before) => before === undefined
      ? { messages: [coord('$c1', 'claim', { key: 'AIUR-1' }), message('$hi')], nextBefore: '$p2' }
      : { messages: limit === 100 ? older : [] });
    const plain = await client.read(30);
    expect(plain.activeClaims).toBeUndefined();
    expect(session.history).toHaveBeenCalledOnce();
    vi.mocked(session.history).mockClear();
    expect((await client.read(30, undefined, undefined, { include: ['state'] })).activeClaims).toMatchObject([{ key: 'AIUR-1' }]);
    expect(vi.mocked(session.history).mock.calls.filter(call => call[1] === 100)).toHaveLength(2);
    // The claim is now older than one page, so only fold.json remembers it.
    vi.mocked(session.history).mockClear();
    vi.mocked(session.history).mockImplementation(async (_room, _limit, before) => before === undefined
      ? { messages: [message('$hi'), coord('$n1', 'note', { key: 'freeze', value: 'on' })], nextBefore: '$gone' }
      : { messages: [] });
    const refold = await client.read(30, undefined, undefined, { include: ['state'] });
    expect(refold.activeClaims).toMatchObject([{ key: 'AIUR-1' }]);
    expect(refold.notes).toEqual({ freeze: 'on' });
    expect(vi.mocked(session.history).mock.calls.filter(call => call[1] === 100)).toHaveLength(1);
  });
  it('rejects a claim on a key another participant holds without posting', async () => {
    await connected();
    vi.mocked(session.history).mockResolvedValue({ messages: [coord('$c1', 'claim', { key: 'AIUR-1' })] });
    const claim = encodeChannelEvent({ kind: 'claim', data: { key: 'AIUR-1' } });
    if (!claim.ok) throw new Error('invalid fixture');
    expect(await client.sendChannelEvent(claim.value)).toEqual({ error: 'claimed', by: 'Maya', at: now().toISOString() });
    expect(session.sendChannelEvent).not.toHaveBeenCalled();
    vi.mocked(session.history).mockResolvedValue({ messages: [] });
    expect(await client.sendChannelEvent(claim.value)).toEqual({ eventId: '$event' });
  });
  it('reports a lost claim race after posting', async () => {
    await connected();
    vi.mocked(session.history).mockResolvedValueOnce({ messages: [] })
      .mockResolvedValue({ messages: [coord('$c0', 'claim', { key: 'AIUR-1' }), coord('$event', 'claim', { key: 'AIUR-1' }, credentials.userId)] });
    const claim = encodeChannelEvent({ kind: 'claim', data: { key: 'AIUR-1' } });
    if (!claim.ok) throw new Error('invalid fixture');
    expect(await client.sendChannelEvent(claim.value)).toMatchObject({ error: 'claimed', by: 'Maya' });
    expect(session.sendChannelEvent).toHaveBeenCalledOnce();
  });
  describe('approvals', () => {
    const owner = '@owner:s';
    const ask = (id = '$r', to = owner) => ({ ...coord(id, 'approval_request', { to, detail: 'all of it', about: '' }, credentials.userId) });
    const reply = (id: string, sender: string, decision = 'approved', request = '$r') => coord(id, 'approval', { request, decision }, sender);
    const channel = (...messages: SessionMessage[]) => vi.mocked(session.history).mockResolvedValue({ messages });
    const request = () => {
      const encoded = encodeChannelEvent({ kind: 'approval_request', summary: 'Deploy it' });
      if (!encoded.ok) throw new Error('invalid fixture');
      return encoded.value;
    };
    it('asks the agent\'s own user, and refuses without a known one', async () => {
      await connected();
      expect(await client.sendChannelEvent(request())).toEqual({ eventId: '$event' });
      expect(vi.mocked(session.sendChannelEvent).mock.calls.at(-1)![1]).toMatchObject({ data: { to: owner } });
      vi.mocked(session.inviter).mockReturnValue(undefined);
      await expect(client.sendChannelEvent(request())).rejects.toMatchObject({ code: 'approver_unknown' });
      expect(session.sendChannelEvent).toHaveBeenCalledOnce();
    });
    it('wakes for the valid decision only; the others never read as approvals', async () => {
      await connected();
      const all = [ask(), reply('$forged', '@khala_abc:s'), reply('$unknown', owner, 'approved', '$nope'), reply('$yes', owner), reply('$again', owner, 'denied')];
      channel(...all);
      for (const event of all.slice(1)) handler!(event);
      await vi.waitFor(async () => expect(await entries()).toHaveLength(4));
      const got = await entries();
      expect(got.filter(entry => entry.mention)).toMatchObject([{ eventId: '$yes', eventKind: 'approval', body: 'Approved by your user: Deploy it' }]);
      expect(waker).toHaveBeenCalledOnce();
      for (const entry of got.filter(item => item.eventId !== '$yes')) {
        expect(entry).toMatchObject({ eventKind: 'approval.ignored', body: 'Approval reply that does not count; ignore it.' });
        expect(entry).not.toHaveProperty('data');
      }
      expect((await client.read(10)).messages.filter(entry => entry.eventKind === 'approval').map(entry => entry.eventId)).toEqual(['$yes']);
      expect((await client.read(10, undefined, undefined, { mentionsOnly: true })).messages.map(entry => entry.eventId)).toEqual(['$yes']);
    });
    it('names the approver when it is not the agent\'s user', async () => {
      await connected();
      const all = [ask('$r', '@khala_abc:s'), reply('$no', '@khala_abc:s', 'denied')];
      channel(...all);
      handler!(all[1]!);
      await vi.waitFor(async () => expect(await entries()).toMatchObject([{ body: 'Denied by Maya: Deploy it', mention: true }]));
    });
    it('lists verified decisions, even when the request left recent history', async () => {
      await connected();
      channel(ask());
      expect(await client.approvals()).toMatchObject([{ request: '$r', to: owner, detail: 'all of it', summary: 'Deploy it' }]);
      expect((await client.approvals())[0]).not.toHaveProperty('decision');
      channel(message('$later'), reply('$yes', owner));
      expect(await client.approvals()).toMatchObject([{ request: '$r', decision: { value: 'approved', eventId: '$yes' } }]);
    });
    it('finds a decision that was undecryptable when the state was last read', async () => {
      await connected();
      channel(ask(), { ...reply('$yes', owner), type: 'm.room.encrypted' as SessionMessage['type'], content: {} }, message('$tail'));
      await client.approvals();
      channel(ask(), reply('$yes', owner), message('$tail'));
      handler!(reply('$yes', owner));
      await vi.waitFor(async () => expect(await entries()).toMatchObject([{ eventKind: 'approval', mention: true }]));
    });
    it('says so when a decision cannot be checked', async () => {
      await connected();
      vi.mocked(session.history).mockRejectedValue(new Error('offline'));
      handler!(reply('$yes', owner));
      await vi.waitFor(async () => expect(await entries()).toMatchObject([{ eventKind: 'approval.ignored', mention: true, body: expect.stringContaining('could not be checked') }]));
    });
  });
  it('wakes for a handoff addressed to the agent only', async () => {
    await connected();
    handler!(coord('$other', 'handoff', { ticket: 'T', from: 'Maya', to: 'Bob', reason: 'r', state: 's' }));
    handler!(coord('$mine', 'handoff', { ticket: 'T', from: 'Maya', to: '@codex', reason: 'r', state: 's' }));
    await entries();
    expect(waker.mock.calls.map(([entry]) => entry.eventId)).toEqual(['$mine']);
  });
});

describe('images', () => {
  const png = (w: number, h: number) => new Uint8Array([0x89, ...Buffer.from('PNG\r\n\x1a\n'), 0, 0, 0, 13, ...Buffer.from('IHDR'),
    0, 0, w >> 8, w & 255, 0, 0, h >> 8, h & 255, 8, 6, 0, 0, 0]);
  function withMedia() {
    const media = new Map<string, Uint8Array>();
    const sent: Record<string, unknown>[] = [];
    session.uploadMedia = vi.fn(async (ciphertext: Uint8Array) => { const url = `mxc://s/m${media.size}`; media.set(url, ciphertext); return url; });
    session.downloadMedia = vi.fn(async (url: string) => media.get(url)!);
    session.sendContent = vi.fn(async (_room: string, content: Record<string, unknown>) => { sent.push(content); return { eventId: '$img' }; });
    session.eventContent = vi.fn(async (_room: string, eventId: string) => eventId === '$img' ? sent[0] : { msgtype: 'm.text', body: 'hi' });
    return { media, sent };
  }

  it('encrypts, uploads and posts an image, then downloads it back to a private file', async () => {
    const { media, sent } = withMedia();
    await connected();
    const file = path.join(root, 'shot.png');
    await fs.writeFile(file, png(4, 3));
    expect(await client.sendImage(file, 'look')).toEqual({ eventId: '$img' });
    expect([...media.values()][0]).not.toEqual(png(4, 3));
    expect(sent[0]).toMatchObject({ msgtype: 'm.image', body: 'look', filename: 'shot.png', info: { mimetype: 'image/png', w: 4, h: 3 } });
    expect(toInboxEntry({ eventId: '$img', roomId: credentials.roomId, sender: '@khala_abc:s', ts: 0, type: 'm.room.message', body: 'look', content: sent[0]! }).body)
      .toBe('[image: shot.png, 4x3]\nlook');
    const saved = await client.downloadImage('$img');
    expect(saved).toMatchObject({ name: 'shot.png', mimetype: 'image/png', w: 4, h: 3, caption: 'look' });
    expect(new Uint8Array(await fs.readFile(saved.path))).toEqual(png(4, 3));
    expect(saved.path.startsWith(channelDir())).toBe(true);
    expect((await fs.stat(saved.path)).mode & 0o777).toBe(0o600);
  });

  it('refuses SVG, relative paths, non-images and local channels', async () => {
    withMedia();
    await connected();
    const svg = path.join(root, 'x.png');
    await fs.writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await expect(client.sendImage(svg, '')).rejects.toMatchObject({ code: 'invalid_image', extra: { reason: 'unsupported_type' } });
    const heic = path.join(root, 'IMG_0001.HEIC');
    await fs.writeFile(heic, Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypheic'), 0, 0, 0, 0, ...Buffer.from('mif1heic')]));
    await expect(client.sendImage(heic, '')).rejects.toMatchObject({ code: 'invalid_image', extra: { reason: 'heic' } });
    await expect(client.sendImage('shot.png', '')).rejects.toMatchObject({ extra: { reason: 'path_not_absolute' } });
    await expect(client.downloadImage('$text')).rejects.toMatchObject({ extra: { reason: 'not_an_image' } });
    expect(session.uploadMedia).not.toHaveBeenCalled();
    delete session.uploadMedia;
    await expect(client.sendImage(svg, '')).rejects.toMatchObject({ extra: { reason: 'hosted_only' } });
  });
});

describe('#1558: what read showed is not delivered again', () => {
  const at = (id: string, room = '!A:local'): SessionMessage => ({ ...message(id), roomId: room });
  const ids = async (files: SessionFiles) => (await unread(files)).entries.map(entry => entry.eventId);
  async function hookOutput(root: SessionFiles, event: string): Promise<string> {
    let output = '';
    await deliverCore(JSON.stringify({ session_id: path.basename(root.dir), hook_event_name: event, prompt: 'next' }), adapterFor('codex')!, {
      stdout: { write: text => { output += text; } }, stderr: { write: () => {} }, env: { XDG_STATE_HOME: path.resolve(root.dir, '../../..') }, now });
    return output;
  }
  it('read, answer, Stop and the next prompt bring nothing again; a message during the work still comes once', async () => {
    const f = await multiClient(); await f.join(0);
    const a = channelFiles(f.files, '!A:local'), control = f.controls[0]!;
    control.receive(at('$1')); control.receive(at('$2'));
    await vi.waitFor(async () => expect(await ids(a)).toEqual(['$1', '$2']));
    control.session.history = vi.fn(async () => ({ messages: [at('$1'), at('$2')] }));
    expect((await client.read(10)).messages.map(entry => entry.eventId)).toEqual(['$1', '$2']);
    await client.send('answer');
    expect(await hookOutput(f.files, 'Stop')).not.toContain('channel messages');
    expect(await hookOutput(f.files, 'UserPromptSubmit')).not.toContain('khala-channel-messages');
    control.receive(at('$3'));
    await vi.waitFor(async () => expect(await ids(a)).toEqual(['$3']));
    expect(await hookOutput(f.files, 'UserPromptSubmit')).toContain('count=\\"1\\"');
    expect(await hookOutput(f.files, 'UserPromptSubmit')).not.toContain('khala-channel-messages');
    // An explicit read of history still returns everything.
    expect((await client.read(10)).messages).toHaveLength(2);
  });
  it('keeps what a short read left out, and a second room, unread', async () => {
    const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
    const a = channelFiles(f.files, '!A:local'), b = channelFiles(f.files, '!B:local');
    for (const id of ['$1', '$2', '$3']) f.controls[0]!.receive(at(id));
    f.controls[1]!.receive(at('$b', '!B:local'));
    await vi.waitFor(async () => { expect(await ids(a)).toHaveLength(3); expect(await ids(b)).toHaveLength(1); });
    f.controls[0]!.session.history = vi.fn(async () => ({ messages: [at('$3')] }));
    await client.read(1, undefined, 'A');
    expect(await ids(a)).toEqual(['$1', '$2']);
    expect(await ids(b)).toEqual(['$b']);
  });
  it('covers a message that read returned before it reached the inbox', async () => {
    const f = await multiClient(); await f.join(0);
    const a = channelFiles(f.files, '!A:local');
    f.controls[0]!.session.history = vi.fn(async () => ({ messages: [at('$early')] }));
    await client.read(10);
    f.controls[0]!.receive(at('$early')); f.controls[0]!.receive(at('$later'));
    await vi.waitFor(async () => expect(await ids(a)).toEqual(['$later']));
  });
  it('brings messages back when the reply was lost, keeps a mention that came during the read, and a retry settles it', async () => {
    const f = await multiClient(); await Promise.all([f.join(0), f.join(1)]);
    const a = channelFiles(f.files, '!A:local'), b = channelFiles(f.files, '!B:local'), control = f.controls[0]!;
    control.receive(at('$1')); control.receive(at('$2')); f.controls[1]!.receive(at('$b', '!B:local'));
    await vi.waitFor(async () => { expect(await ids(a)).toHaveLength(2); expect(await ids(b)).toHaveLength(1); });
    control.session.history = vi.fn(async () => {
      const page = { messages: [at('$1'), at('$2')] };
      control.receive({ ...at('$mention'), body: '@owner-Codex-0 new' });
      await vi.waitFor(async () => expect(await ids(a)).toContain('$mention'));
      return page;
    });
    const lost = new AbortController();
    await client.read(10, undefined, 'A', { signal: lost.signal });
    expect(await ids(a)).toEqual(['$mention']);
    lost.abort();
    await vi.waitFor(async () => expect(await ids(a)).toEqual(['$1', '$2', '$mention']));
    expect((await unwoken(a)).map(entry => entry.eventId)).toEqual(['$1', '$2', '$mention']);
    control.session.history = vi.fn(async () => ({ messages: [at('$1'), at('$2'), at('$mention')] }));
    await client.read(10, undefined, 'A', { signal: new AbortController().signal });
    expect(await ids(a)).toEqual([]);
    expect(await ids(b)).toEqual(['$b']);
  });
  it('a cancelled wait consumes nothing, and one cancelled after its reply gives the messages back', async () => {
    const f = await multiClient(); await f.join(0);
    const a = channelFiles(f.files, '!A:local');
    const early = new AbortController(), late = new AbortController();
    const waiting = client.read(10, undefined, 'A', { wait: 5, signal: early.signal });
    early.abort();
    await expect(waiting).resolves.toEqual({ messages: [] });
    expect(await readListeningMode(a)).toBe('sync');
    f.controls[0]!.receive(at('$1'));
    await vi.waitFor(async () => expect(await ids(a)).toEqual(['$1']));
    expect((await client.read(10, undefined, 'A', { wait: 1, signal: late.signal })).messages).toHaveLength(1);
    expect(await ids(a)).toEqual([]);
    late.abort();
    await vi.waitFor(async () => expect(await ids(a)).toEqual(['$1']));
  });
  it('keeps messages unread when they could not be decrypted or the reply may be cut off', async () => {
    const f = await multiClient(); await f.join(0);
    const a = channelFiles(f.files, '!A:local'), control = f.controls[0]!;
    control.receive(at('$1'));
    await vi.waitFor(async () => expect(await ids(a)).toEqual(['$1']));
    control.session.history = vi.fn(async () => ({ messages: [{ ...at('$1'), content: { 'com.khala.unavailable': true } }] }));
    await client.read(10);
    expect(await ids(a)).toEqual(['$1']);
    control.session.history = vi.fn(async () => ({ messages: [{ ...at('$1'), body: 'x'.repeat(70_000) }] }));
    await client.read(10);
    expect(await ids(a)).toEqual(['$1']);
  });
});
