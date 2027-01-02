import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createKhalaAgentClient } from '../client-impl';
import { writeActivity } from '../activity';
import { channelFiles, ensureStateDir, openSessionDir, readStatus, writeStateFile } from '../state';
import type { ChannelSession, SessionMessage } from '../transport';
import { createCodexWaker } from '../wake/codex';
import { STOP_NUDGE } from '../harness/adapter';
import { readCursor } from '../inbox';
import { createRealClientFactory } from './wiring';
import { runMcpCommand } from './main';
import { PassThrough } from 'node:stream';

it('restores a daemon Codex channel without CODEX_THREAD_ID and queues an owner message without any tool call', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-startup-wake-'));
  const env = { XDG_STATE_HOME: root };
  const files = await openSessionDir('codex', 'thread', env);
  const roomId = '!channel:local';
  const nested = channelFiles(files, roomId);
  const secret = 'S'.repeat(43);
  const credentials = { transport: 'local' as const, homeserver: 'http://127.0.0.1:47830', userId: '@agent:local', accessToken: 'private', deviceId: 'device', roomId };
  await ensureStateDir(nested.dir);
  await writeStateFile(files.dir, 'rejoin.json', { secret });
  await writeStateFile(nested.dir, 'channel.json', { roomId, channelName: 'Release', joinedAt: new Date().toISOString() });
  await writeStateFile(nested.dir, 'resume.json', { link: 'http://127.0.0.1:47830/join/abcdefgh', label: 'Agent', roomId,
    workspace: process.cwd(), secretHash: createHash('sha256').update(secret).digest('hex'), localCredentials: credentials });
  await writeActivity(files, 'idle');
  let intake: ((message: SessionMessage) => void) | undefined;
  const session: ChannelSession = {
    userId: credentials.userId, inviter: () => '@owner:local', displayName: () => 'Agent', roomName: () => 'Release',
    onMessage(handler) { intake = handler; return () => { intake = undefined; }; },
    onListeningModeCommand: () => () => {}, publishListeningMode: async () => {}, waitForInvite: async () => {}, join: async () => {},
    history: async () => ({ messages: [] }), send: async () => ({ eventId: '$send' }), sendChannelEvent: async () => ({ eventId: '$event' }), stop: async () => {},
  };
  const queue = vi.fn(async () => ({ status: 'queued' as const }));
  const factory = createRealClientFactory(env, {
    createClient: options => createKhalaAgentClient({ ...options, startSession: async () => session }),
    createWaker: options => createCodexWaker({ ...options, port: { run: queue }, probe: async () => ({ available: true }), pollMs: 100_000 }),
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const running = runMcpCommand(['--harness', 'codex'], { env, input, output, createClient: factory });
  try {
    await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'connected' }), { timeout: 10_000 });
    intake!({ eventId: '$owner', roomId, sender: '@owner:local', ts: Date.now(), type: 'm.room.message', body: '@Agent hello', content: {} });
    await vi.waitFor(() => expect(queue).toHaveBeenCalledOnce());
    expect(queue.mock.calls[0]).toEqual([['queue', '--thread', 'thread', '--message', expect.any(String)], expect.any(AbortSignal)]);
  } finally { input.end(); await running; output.destroy(); await fs.rm(root, { recursive: true, force: true }); }
}, 20_000);

it('keeps the Claude SessionStart reminder after old control returns an unconfirmed restore', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-old-control-'));
  const env = { XDG_STATE_HOME: root };
  const files = await openSessionDir('claude', 'thread', env);
  const roomId = '!channel:hosted';
  const nested = channelFiles(files, roomId);
  const secret = 'S'.repeat(43);
  await ensureStateDir(nested.dir);
  await writeStateFile(files.dir, 'rejoin.json', { secret });
  await writeStateFile(nested.dir, 'channel.json', { roomId, channelName: 'Release', joinedAt: new Date().toISOString() });
  await writeStateFile(nested.dir, 'resume.json', { link: 'https://khala.example/join/abcdefgh', label: 'Agent', roomId,
    workspace: process.cwd(), secretHash: createHash('sha256').update(secret).digest('hex') });
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ joinId: 'pending', pollSecret: 'private',
    confirmUrl: 'https://khala.example/agent/confirm?joinId=pending', expiresAt: new Date(Date.now() + 600_000).toISOString() }), { status: 201 }));
  const start = vi.fn();
  const factory = createRealClientFactory(env, {
    createClient: options => createKhalaAgentClient({ ...options, fetch: fetcher, startSession: start }),
  });
  const client = factory({ harness: 'claude', sessionId: 'thread' });
  try {
    await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'disconnected', detail: 'rejoin_needed' }), { timeout: 10_000 });
    expect(fetcher).toHaveBeenCalledOnce(); // No polling of the abandoned server request.
    expect(start).not.toHaveBeenCalled();
    vi.stubEnv('XDG_STATE_HOME', root);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { default: sessionStart } = await import('../../hooks/session-start');
      await sessionStart(JSON.stringify({ session_id: 'thread', hook_event_name: 'SessionStart' }), []);
      expect(String(stdout.mock.calls[0]?.[0])).toContain('previously authorized');
    } finally { stdout.mockRestore(); vi.unstubAllEnvs(); }
  } finally { await client.close(); await fs.rm(root, { recursive: true, force: true }); }
}, 20_000);

it('arms Claude before clean-exit restoration and wakes before its first Stop', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-claude-resume-wake-'));
  const env = { XDG_STATE_HOME: root, PWD: process.cwd(), CLAUDE_CODE_ENTRYPOINT: 'cli' };
  const files = await openSessionDir('claude', 'thread', env);
  const roomId = '!resume:local';
  const nested = channelFiles(files, roomId);
  const secret = 'S'.repeat(43);
  const credentials = { transport: 'local' as const, homeserver: 'http://127.0.0.1:47830', userId: '@agent:local', accessToken: 'private', deviceId: 'device', roomId };
  await ensureStateDir(nested.dir);
  await writeStateFile(files.dir, 'rejoin.json', { secret });
  await writeStateFile(nested.dir, 'channel.json', { roomId, channelName: 'Resume', joinedAt: new Date().toISOString() });
  await writeStateFile(nested.dir, 'resume.json', { link: 'http://127.0.0.1:47830/join/abcdefgh', label: 'Agent', roomId,
    workspace: process.cwd(), secretHash: createHash('sha256').update(secret).digest('hex'), localCredentials: credentials });
  let intake: ((message: SessionMessage) => void) | undefined;
  const session: ChannelSession = {
    userId: credentials.userId, inviter: () => '@owner:local', displayName: () => 'Agent', roomName: () => 'Resume',
    onMessage(handler) { intake = handler; return () => { intake = undefined; }; },
    onListeningModeCommand: () => () => {}, publishListeningMode: async () => {}, waitForInvite: async () => {}, join: async () => {},
    history: async () => ({ messages: [] }), send: async () => ({ eventId: '$send' }), sendChannelEvent: async () => ({ eventId: '$event' }), stop: async () => {},
  };
  const firstFactory = createRealClientFactory(env, { createClient: options => createKhalaAgentClient({ ...options, startSession: async () => session }) });
  const first = firstFactory({ harness: 'claude', sessionId: 'thread' });
  let resumed: ReturnType<typeof firstFactory> | undefined;
  let wake: Promise<number> | undefined;
  let releaseRestore: (() => void) | undefined;
  try {
    await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'connected' }), { timeout: 10_000 });
    await first.close();
    expect(await readStatus(nested)).toMatchObject({ state: 'disconnected', detail: 'closed' });
    vi.stubEnv('XDG_STATE_HOME', root);
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
    vi.stubEnv('PWD', process.cwd());
    const input = JSON.stringify({ session_id: 'thread', hook_event_name: 'SessionStart', source: 'resume' });
    const { default: startHook } = await import('../../hooks/session-start');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await writeActivity(files, 'busy');
    await startHook(input, []);
    stdout.mockRestore();
    expect(JSON.parse(await fs.readFile(path.join(files.dir, 'activity.json'), 'utf8'))).toMatchObject({ state: 'idle' });
    const { watch } = await import('../../hooks/claude-wake');
    const stderr = { write: vi.fn() };
    wake = watch(input, [], { env: { ...env, KHALA_WAKE_TEST_POLL_MS: '10', KHALA_WAKE_TEST_DEADLINE_MS: '20000' }, now: () => new Date(), stderr });
    const owner = path.join(files.dir, 'watcher.json');
    await vi.waitFor(async () => expect(JSON.parse(await fs.readFile(owner, 'utf8'))).toMatchObject({ state: 'armed' }), { timeout: 10_000 });
    const nonce = JSON.parse(await fs.readFile(owner, 'utf8')).nonce;
    const restoring = new Promise<void>(resolve => { releaseRestore = resolve; });
    const secondFactory = createRealClientFactory(env, { createClient: options => createKhalaAgentClient({ ...options, startSession: async () => { await restoring; return session; } }) });
    resumed = secondFactory({ harness: 'claude', sessionId: 'thread' });
    await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'joining' }), { timeout: 10_000 });
    expect(JSON.parse(await fs.readFile(owner, 'utf8'))).toMatchObject({ nonce, state: 'armed' });
    releaseRestore!();
    await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'connected' }), { timeout: 10_000 });
    intake!({ eventId: '$before-stop', roomId, sender: '@owner:local', ts: Date.now(), type: 'm.room.message', body: '@Agent hello', content: {} });
    expect(await wake).toBe(2);
    expect(stderr.write).toHaveBeenCalledExactlyOnceWith('Khala: new channel messages. They arrive in the next hook context.\n');
    expect(JSON.parse(await fs.readFile(owner, 'utf8'))).toMatchObject({ nonce, state: 'woke' });
  } finally {
    releaseRestore?.();
    await first.close();
    await resumed?.close();
    await wake;
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);


it.each(['session-start', 'idle'])('restores both OpenCode channels from a late %s hook and delivers gap messages once', async event => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-opencode-restore-'));
  const env = { XDG_STATE_HOME: root };
  const files = await openSessionDir('opencode', 'ses_resumed', env);
  const secret = 'S'.repeat(43);
  await writeStateFile(files.dir, 'rejoin.json', { secret });
  const rooms = ['!local:local', '!hosted:test'];
  for (const [index, roomId] of rooms.entries()) {
    const nested = channelFiles(files, roomId);
    await ensureStateDir(nested.dir);
    await writeStateFile(nested.dir, 'channel.json', { roomId, channelName: `Channel ${index}`, joinedAt: new Date(Date.now() - 60_000).toISOString() });
    await writeStateFile(nested.dir, 'resume.json', { link: `http://127.0.0.1:47830/join/channel${index}`, label: 'Agent', roomId,
      workspace: process.cwd(), secretHash: createHash('sha256').update(secret).digest('hex'),
      ...(index === 0 ? { localCredentials: { transport: 'local', homeserver: 'http://127.0.0.1:47830', userId: '@agent:local', accessToken: 'private', deviceId: 'device', roomId } } : {}) });
  }
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const request = String(url);
    if (request.endsWith('/api/agent/join')) return new Response(JSON.stringify({ joinId: 'restored', pollSecret: 'private',
      confirmUrl: 'http://127.0.0.1:47830/agent/confirm', expiresAt: new Date(Date.now() + 60_000).toISOString(), autoConfirmed: true }), { status: 201 });
    if (request.includes('/poll')) return new Response(JSON.stringify({ state: 'confirmed', credentials: { homeserver: 'https://matrix.example', userId: '@agent:test',
      accessToken: 'private', deviceId: 'device', roomId: rooms[1] } }), { status: 200 });
    return new Response(null, { status: 204 });
  });
  const start = vi.fn(async (credentials: { roomId: string; userId: string }): Promise<ChannelSession> => ({
    userId: credentials.userId, inviter: () => '@owner:test', displayName: () => 'Agent', roomName: () => credentials.roomId,
    onMessage: () => () => {}, onListeningModeCommand: () => () => {}, publishListeningMode: async () => {},
    waitForInvite: async () => {}, join: async () => {},
    history: async () => ({ messages: [{ eventId: `$gap-${credentials.roomId}`, roomId: credentials.roomId, sender: '@owner:test',
      ts: Date.now(), type: 'm.room.message', body: `gap for ${credentials.roomId}`, content: {} }] }),
    send: async () => ({ eventId: '$send' }), sendChannelEvent: async () => ({ eventId: '$event' }), stop: async () => {},
  }));
  const factory = createRealClientFactory(env, { createClient: options => createKhalaAgentClient({ ...options, fetch: fetcher, startSession: start }) });
  const input = new PassThrough(), output = new PassThrough();
  const running = runMcpCommand(['--harness', 'opencode'], { env, input, output, createClient: factory });
  const { deliver } = await import('../../hooks/deliver');
  let frame = '', stderr = '';
  const io = { env, now: () => new Date(), stdout: { write: (text: string) => { frame += text; } }, stderr: { write: (text: string) => { stderr += text; } } };
  try {
    await deliver(JSON.stringify({ session_id: 'ses_resumed', event }), ['--harness', 'opencode'], io);
    await vi.waitFor(async () => {
      for (const roomId of rooms) expect(await readStatus(channelFiles(files, roomId))).toMatchObject({ state: 'connected' });
    }, { timeout: 4_000 });
    // #1303: an idle wake is a user turn, so it carries only the constant nudge (the agent reads the gap with read).
    await deliver(JSON.stringify({ session_id: 'ses_resumed', event: 'idle' }), ['--harness', 'opencode'], io);
    expect(frame).toMatch(/^Khala: channel messages are waiting/);
    expect(frame).toContain(STOP_NUDGE);
    expect(frame).not.toContain('gap for');
    for (const roomId of rooms) expect(await readCursor(channelFiles(files, roomId))).toMatchObject({ lastDeliveredEventId: `$gap-${roomId}`, deliveredCount: 1 });
    frame = '';
    await deliver(JSON.stringify({ session_id: 'ses_resumed', event: 'idle' }), ['--harness', 'opencode'], io);
    expect(frame).toBe('');
    expect(stderr).toBe('');
    expect(start).toHaveBeenCalledTimes(2);
  } finally { input.end(); await running; output.destroy(); await fs.rm(root, { recursive: true, force: true }); }
});

it('restores a Claude channel across MCP restarts and config dirs, rejoins without a link, and forgets a left channel', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-claude-switch-'));
  const env = { XDG_STATE_HOME: root, PWD: process.cwd(), CLAUDE_CODE_SESSION_ID: 'thread' };
  const files = await openSessionDir('claude', 'thread', env);
  const roomId = '!switch:local';
  const nested = channelFiles(files, roomId);
  const secret = 'S'.repeat(43);
  const credentials = { transport: 'local' as const, homeserver: 'http://127.0.0.1:47830', userId: '@agent:local', accessToken: 'private', deviceId: 'device', roomId };
  await ensureStateDir(nested.dir);
  await writeStateFile(files.dir, 'rejoin.json', { secret });
  await writeStateFile(nested.dir, 'channel.json', { roomId, channelName: 'Switch', joinedAt: new Date().toISOString() });
  await writeStateFile(nested.dir, 'resume.json', { link: 'http://127.0.0.1:47830/join/abcdefgh', label: 'Agent', roomId,
    workspace: process.cwd(), secretHash: createHash('sha256').update(secret).digest('hex'), localCredentials: credentials });
  const session: ChannelSession = {
    userId: credentials.userId, inviter: () => '@owner:local', displayName: () => 'Agent', roomName: () => 'Switch',
    onMessage: () => () => {}, onListeningModeCommand: () => () => {}, publishListeningMode: async () => {}, waitForInvite: async () => {}, join: async () => {},
    history: async () => ({ messages: [] }), send: async () => ({ eventId: '$send' }), sendChannelEvent: async () => ({ eventId: '$event' }), stop: async () => {},
  };
  let offline = false;
  const start = vi.fn(async () => { if (offline) throw new Error('offline'); return session; });
  const factory = (configDir: string) => createRealClientFactory({ ...env, CLAUDE_CONFIG_DIR: configDir },
    { createClient: options => createKhalaAgentClient({ ...options, startSession: start, autoConfirmWaitMs: 1_000 }) });
  try {
    // A login switch restarts MCP with the same session ID and another CLAUDE_CONFIG_DIR.
    for (const configDir of ['/profile/default', '/profile/second']) {
      const input = new PassThrough(), output = new PassThrough();
      const running = runMcpCommand([], { env: { ...env, CLAUDE_CONFIG_DIR: configDir }, input, output, createClient: factory(configDir) });
      try { await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'connected' }), { timeout: 10_000 }); }
      finally { input.end(); await running; output.destroy(); }
      expect(await readStatus(nested)).toMatchObject({ state: 'disconnected', detail: 'closed' });
    }
    // Auto-restore fails transiently; an explicit join without a link rejoins from saved state.
    offline = true;
    const client = factory('/profile/default')({ harness: 'claude', sessionId: 'thread' });
    try {
      await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'disconnected' }), { timeout: 10_000 });
      offline = false;
      await expect(client.join(undefined, 'Claude')).resolves.toMatchObject({ state: 'connected', channelName: 'Switch' });
      await client.leave('Switch');
    } finally { await client.close(); }
    // An explicit leave is never restored, and a bare rejoin has nothing to use.
    const calls = start.mock.calls.length;
    const after = factory('/profile/second')({ harness: 'claude', sessionId: 'thread' });
    try {
      await expect(after.join(undefined, 'Claude')).rejects.toMatchObject({ code: 'link_unavailable' });
      expect((await after.status()).channels).toEqual([]);
      expect(start).toHaveBeenCalledTimes(calls);
    } finally { await after.close(); }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 20_000);

it('reconnects a linked channel at MCP start after SIGTERM and a resume under another CLAUDE_CONFIG_DIR, with no link', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-claude-sigterm-'));
  const env = { XDG_STATE_HOME: root, PWD: process.cwd(), CLAUDE_CODE_SESSION_ID: 'thread' };
  const roomId = '!kill:local';
  const nested = channelFiles(await openSessionDir('claude', 'thread', env), roomId);
  const credentials = { transport: 'local' as const, homeserver: 'http://127.0.0.1:47830', userId: '@agent:local', accessToken: 'private', deviceId: 'device', roomId };
  const session: ChannelSession = {
    userId: credentials.userId, inviter: () => '@owner:local', displayName: () => 'Agent', roomName: () => 'Kill',
    onMessage: () => () => {}, onListeningModeCommand: () => () => {}, publishListeningMode: async () => {}, waitForInvite: async () => {}, join: async () => {},
    history: async () => ({ messages: [] }), send: async () => ({ eventId: '$send' }), sendChannelEvent: async () => ({ eventId: '$event' }), stop: async () => {},
  };
  const joinApi = {
    requestJoin: vi.fn(async () => ({ origin: 'http://127.0.0.1:47830', joinId: 'join', pollSecret: 'poll', confirmUrl: 'http://127.0.0.1:47830/confirm', expiresAt: new Date(Date.now() + 600_000).toISOString(), autoConfirmed: true as const })),
    pollJoin: vi.fn(async () => credentials), reportReady: vi.fn(async () => {}),
  };
  const start = vi.fn(async () => session);
  const factory = (configDir: string) => createRealClientFactory({ ...env, CLAUDE_CONFIG_DIR: configDir },
    { createClient: options => createKhalaAgentClient({ ...options, env: { ...env, CLAUDE_CONFIG_DIR: configDir }, joinApi, startSession: start }) });
  // The first process joins from a link, then is killed: no close(), so no clean shutdown state.
  const killed = factory('/profile/default')({ harness: 'claude', sessionId: 'thread' });
  const input = new PassThrough(), output = new PassThrough();
  try {
    await expect(killed.join('http://127.0.0.1:47830/join/abcdefgh', 'Claude')).resolves.toMatchObject({ state: 'connected' });
    const running = runMcpCommand([], { env: { ...env, CLAUDE_CONFIG_DIR: '/profile/second' }, input, output, createClient: factory('/profile/second') });
    try {
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2), 5_000);
      await vi.waitFor(async () => expect(await readStatus(nested)).toMatchObject({ state: 'connected' }), { timeout: 10_000 });
      expect(joinApi.requestJoin).toHaveBeenCalledOnce(); // Nobody supplied the link again.
    } finally { input.end(); await running; output.destroy(); }
  } finally { await killed.close(); await fs.rm(root, { recursive: true, force: true }); }
}, 20_000);

it('migrates an old flat-layout channel to its newest room and reports reinvite_needed for a bare join', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-claude-legacy-'));
  const env = { XDG_STATE_HOME: root, PWD: process.cwd() };
  const files = await openSessionDir('claude', 'thread', env);
  await writeStateFile(files.dir, 'rejoin.json', { secret: 'S'.repeat(43) });
  // An older client wrote one session-level inbox; the channel later moved to a new room.
  await fs.writeFile(files.inbox, ['!old:test', '!new:test'].map(roomId => JSON.stringify({ roomId })).join('\n') + '\n', { mode: 0o600 });
  const start = vi.fn();
  const client = createKhalaAgentClient({ harness: 'claude', sessionId: 'thread', env: { ...env, CLAUDE_CONFIG_DIR: '/profile/second' }, startSession: start });
  try {
    await expect(client.join(undefined, 'Claude')).rejects.toMatchObject({ code: 'link_unavailable', extra: { reason: 'reinvite_needed' } });
    expect((await client.status()).channels?.map(channel => channel.roomId)).toEqual(['!new:test']);
    expect(start).not.toHaveBeenCalled();
  } finally { await client.close(); await fs.rm(root, { recursive: true, force: true }); }
});
