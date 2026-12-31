import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KhalaClientError, type KhalaAgentClient } from '../client';
import { sessionFiles } from '../state';
import { createPlaceholderClient, runMcpCommand, type ClientFactory } from './main';
import { CHATGPT_CLIENT_ID, CHATGPT_REDIRECT_URI } from './oauth/routes';
import { openGrantStore } from './oauth/store';
import { MAX_FRAME_BYTES } from './server';

const PUBLIC = 'https://nook.example.ts.net';
const HOSTED = 'https://khala.example.test';
const agentDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Per-session rooms in one state root; each fake client sees only its own session's rooms. */
function roomFactory(rooms: Record<string, Set<string>>, gate?: Promise<void>) {
  const createClient = vi.fn<ClientFactory>(({ harness, sessionId }) => {
    const mine = rooms[`${harness}/${sessionId}`] ?? new Set<string>();
    const check = (channel?: string) => { if (channel !== undefined && !mine.has(channel)) throw new KhalaClientError('channel_unknown'); };
    return {
      ...createPlaceholderClient(),
      join: vi.fn(async () => { throw new Error('join must not be reached'); }),
      async status() { await gate; return { state: 'connected', unread: 0, listeningMode: 'sync' }; },
      async read(_limit: number, _before?: string, channel?: string) {
        check(channel);
        return { messages: [...mine].filter(room => channel === undefined || room === channel).map((room, i) => ({ channel: room, eventId: `$${i}` })) } as never;
      },
      async send(_text: string, channel?: string) { check(channel); return { eventId: '$sent' }; },
      close: vi.fn(async () => {}),
    } satisfies KhalaAgentClient;
  });
  return createClient;
}

let root: string;
let env: NodeJS.ProcessEnv;
let stop: AbortController;
let running: Promise<number> | undefined;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-mcp-http-'));
  env = { HOME: root, XDG_STATE_HOME: root, PATH: '' };
  stop = new AbortController();
});
afterEach(async () => {
  stop.abort();
  await running;
  running = undefined;
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

const storeFor = (sessionId: string, harness: 'chatgpt' | 'claude' = 'chatgpt') => openGrantStore({ sessionDir: sessionFiles(harness, sessionId, env).dir });
const tokenFor = async (sessionId: string, harness: 'chatgpt' | 'claude' = 'chatgpt') => (await storeFor(sessionId, harness)
  .issueGrant({ clientId: CHATGPT_CLIENT_ID, session: { harness, sessionId }, resource: `${PUBLIC}/mcp`, scope: 'khala' })).accessToken;

/** Starts `khala mcp --http` for session A on a free port and returns its base URL. */
async function start(createClient: ClientFactory, extra: string[] = []): Promise<string> {
  const write = process.stderr.write.bind(process.stderr);
  let resolvePort: (port: string) => void;
  const port = new Promise<string>(resolve => { resolvePort = resolve; });
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
    const found = /127\.0\.0\.1:(\d+)/.exec(String(chunk));
    if (found) resolvePort(found[1]!); else write(chunk);
    return true;
  }) as typeof process.stderr.write);
  running = runMcpCommand(['--http', '--session', 'A', '--public-url', PUBLIC, '--khala-origin', HOSTED, '--port', '0', ...extra],
    { createClient, env, signal: stop.signal });
  return `http://127.0.0.1:${await port}`;
}

let nextId = 1;
const rpc = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: nextId++, method, ...params === undefined ? {} : { params } });
const tool = (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => rpc('tools/call', { name, arguments: args, ...meta ? { _meta: meta } : {} });
const post = (base: string, body: unknown, token?: string, headers: Record<string, string> = {}) => fetch(`${base}/mcp`, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...token ? { authorization: `Bearer ${token}` } : {}, ...headers } });
const result = async (response: Response) => (await response.json() as { result: { isError?: boolean; structuredContent?: { error?: string }; content: { text: string }[] } }).result;

describe('khala mcp --http', () => {
  it('isolates the bound session: other rooms, forged _meta and removed rooms are refused (success criterion 3)', async () => {
    const rooms = { 'chatgpt/A': new Set(['P']), 'claude/B': new Set(['X']) };
    const createClient = roomFactory(rooms);
    const base = await start(createClient);
    const token = await tokenFor('A');

    const other = await result(await post(base, tool('read', { channel: 'X' }), token));
    expect(other.structuredContent?.error).toBe('channel_unknown');
    const all = await result(await post(base, tool('read', {}), token));
    expect(JSON.parse(all.content[0]!.text).messages.map((m: { channel: string }) => m.channel)).toEqual(['P']);
    const sent = await result(await post(base, tool('send', { text: 'hi', channel: 'X', idempotencyKey: 'k1' }), token));
    expect(sent.isError).toBe(true);
    const forged = await result(await post(base, tool('read', {}, { threadId: 'B', sessionId: 'B', harness: 'claude' }), token));
    expect(JSON.parse(forged.content[0]!.text).messages.map((m: { channel: string }) => m.channel)).toEqual(['P']);
    expect(createClient.mock.calls).toEqual([[{ harness: 'chatgpt', sessionId: 'A', rejoinable: true, onInboxAppend: expect.any(Function) }]]);

    rooms['chatgpt/A'].delete('P'); // the client saw `removed`
    expect((await result(await post(base, tool('read', { channel: 'P' }), token))).structuredContent?.error).toBe('channel_unknown');

    // A token from another session's grant, even in the same state root.
    for (const foreign of [await tokenFor('B', 'claude'), await tokenFor('C')]) {
      const response = await post(base, tool('read', {}), foreign);
      expect(response.status).toBe(401);
    }
  });

  it('refuses remote join links off the hosted origin without any request leaving the process', async () => {
    const createClient = roomFactory({});
    const base = await start(createClient);
    const token = await tokenFor('A');
    const realFetch = globalThis.fetch;
    const stub = vi.fn<typeof fetch>();
    for (const link of [`http://127.0.0.1:4444/join/abc12345`, 'https://evil.example/join/abc12345']) {
      globalThis.fetch = stub;
      let response: Response;
      try { response = await realFetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(tool('join', { link })) }); }
      finally { globalThis.fetch = realFetch; }
      expect((await result(response)).structuredContent?.error).toBe('invalid_link');
    }
    expect(stub).not.toHaveBeenCalled();
    expect(createClient.mock.results[0]!.value.join).not.toHaveBeenCalled();
  });

  it('enforces the door: 401, 421, 403, 413, batch, GET, notification and lenient initialize', async () => {
    const base = await start(roomFactory({}));
    const token = await tokenFor('A');

    const anonymous = await post(base, rpc('tools/list'));
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource", scope="khala"`);
    expect((await post(base, rpc('tools/list'), 'not-a-real-token-xxxxxxxx')).status).toBe(401);

    const { request } = await import('node:http');
    const raw = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const req = request(`${base}/mcp`, { method: 'POST', headers }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end('{}');
    });
    expect(await raw({ host: 'evil.example', authorization: `Bearer ${token}` })).toBe(421);
    expect(await raw({ host: new URL(PUBLIC).host, authorization: `Bearer ${token}`, origin: 'https://evil.example' })).toBe(403);
    expect((await post(base, rpc('ping'), token, { origin: PUBLIC })).status).toBe(200);

    expect((await post(base, 'x'.repeat(MAX_FRAME_BYTES + 1), token)).status).toBe(413);
    const parse = await post(base, '{', token);
    expect(parse.status).toBe(400);
    expect(await parse.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    expect(await (await post(base, [rpc('ping')], token)).json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    expect((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);

    const note = await post(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, token);
    expect(note.status).toBe(202);
    expect(await note.text()).toBe('');
    expect(note.headers.get('mcp-session-id')).toBeNull();

    const init = await post(base, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chatgpt', version: '1' }, futureKey: true }), token);
    expect(((await init.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-03-26');
    const logged = vi.mocked(process.stderr.write).mock.calls.map(([line]) => String(line)).filter(line => line.includes('mcp_handshake'));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toEqual({ at: 'mcp_handshake', method: 'initialize', protocolVersion: '2025-06-18',
      clientInfo: { name: 'chatgpt', version: '1' }, paramKeys: ['protocolVersion', 'capabilities', 'clientInfo', 'futureKey'] });
    expect(logged[0]).not.toContain(token);

    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it('serves the OAuth flow through the door: metadata, consent, token, then /mcp', async () => {
    const base = await start(roomFactory({ 'chatgpt/A': new Set(['P']) }));
    const metadata = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    expect(metadata).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    expect((await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()).token_endpoint).toBe(`${PUBLIC}/token`);

    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const query = new URLSearchParams({ response_type: 'code', client_id: CHATGPT_CLIENT_ID, redirect_uri: CHATGPT_REDIRECT_URI, state: 's',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', resource: `${PUBLIC}/mcp`, scope: 'khala' });
    const page = await fetch(`${base}/authorize?${query}`);
    expect(page.status).toBe(200);
    const nonce = /name="nonce" value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
    const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
    const pairing = await storeFor('A').createPairingCode();
    const redirect = await fetch(`${base}/authorize`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ nonce, pairing }),
      headers: { cookie, origin: PUBLIC } });
    expect(redirect.status).toBe(302);
    const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!;
    const tokens = await (await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code,
      code_verifier: verifier, client_id: CHATGPT_CLIENT_ID, redirect_uri: CHATGPT_REDIRECT_URI, resource: `${PUBLIC}/mcp` }) })).json() as { access_token: string };
    expect((await post(base, rpc('tools/list'), tokens.access_token)).status).toBe(200);
  });

  it('rejects the fifth concurrent call on one grant', async () => {
    let open!: () => void;
    const base = await start(roomFactory({}, new Promise<void>(resolve => { open = resolve; })));
    const token = await tokenFor('A');
    const held = Array.from({ length: 4 }, () => post(base, tool('status', {}), token));
    await vi.waitFor(async () => {
      const fifth = await (await post(base, tool('status', {}), token)).json() as { error?: { code: number } };
      expect(fifth.error?.code).toBe(-32000);
    });
    open();
    for (const response of await Promise.all(held)) expect(response.status).toBe(200);
    expect((await post(base, tool('status', {}), token)).status).toBe(200);
  });

  it('applies a revoke from another process on the next call, without a restart', async () => {
    const base = await start(roomFactory({}));
    const token = await tokenFor('A');
    expect((await post(base, rpc('ping'), token)).status).toBe(200);
    const child = spawnSync(process.execPath, ['bin/khala.mjs', 'mcp', 'revoke', '--session', 'A', '--all'],
      { cwd: agentDir, env: { ...process.env, ...env }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    expect(child.stdout).toBe('Revoked 1 grant.\n');
    expect((await post(base, rpc('ping'), token)).status).toBe(401);
  });

  it('closes the bound client on shutdown', async () => {
    const createClient = roomFactory({});
    await start(createClient);
    stop.abort();
    expect(await running).toBe(0);
    expect(createClient.mock.results[0]!.value.close).toHaveBeenCalledOnce();
  });
});

describe('khala mcp grant subcommands and flags', () => {
  const run = async (argv: string[]) => {
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await runMcpCommand(argv, { createClient: roomFactory({}), env });
    vi.restoreAllMocks();
    return { code, out };
  };

  it('grant prints a pairing code; grants lists; revoke by id', async () => {
    const granted = await run(['grant', '--session', 'A']);
    expect(granted.code).toBe(0);
    expect(granted.out).toMatch(/^Pairing code \(10 min, single use\): [A-Z2-7]{10}\n$/);
    expect((await run(['grants', '--session', 'A'])).out).toBe('No grants.\n');
    await tokenFor('A');
    const [grant] = await storeFor('A').listGrants();
    expect((await run(['grants', '--session', 'A'])).out).toBe(`${grant!.id}  ${grant!.createdAt}  active\n`);
    expect((await run(['revoke', '--session', 'A', grant!.id])).out).toBe('Revoked 1 grant.\n');
    expect((await run(['grants', '--session', 'A'])).out).toContain('revoked');
  });

  it.each([
    [['grant']],
    [['revoke', '--session', 'A']],
    [['--http', '--session', 'A']],
    [['--http', '--session', 'A', '--public-url', 'http://nook.example']],
    [['--http', '--session', 'A', '--public-url', `${PUBLIC}/sub`]],
    [['--http', '--session', 'A', '--public-url', PUBLIC, '--khala-origin', 'http://khala.example']],
    [['--http', '--session', '../x', '--public-url', PUBLIC]],
  ])('rejects bad arguments %j with exit 2', async argv => {
    expect((await run(argv)).code).toBe(2);
  });

  it('--help lists --http', async () => {
    const help = await run(['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('--http');
  });
});
