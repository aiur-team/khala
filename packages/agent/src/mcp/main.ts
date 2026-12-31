import { museCliPath } from '../wake/muse-monitor';
import { Console } from 'node:console';
import type { Readable, Writable } from 'node:stream';
import type { Harness } from '@khala/contracts/m1/agent-join';
import type { InboxEntry } from '@khala/contracts/m1/inbox';
import { KhalaClientError, type KhalaAgentClient } from '../client';
import { codexStartupSessions } from './startup-sessions';
import { createToolRegistry } from './registry';
import { runMcpServer } from './server';
import { resolveHarness, resolveSession } from './session-id';
import { createKhalaTools } from './tools';
import { createRealClientFactory } from './wiring';
import { createMentionEvents } from './events';
import { createMcpHttpServer } from './http';
import { createOAuth } from './oauth/routes';
import { openGrantStore } from './oauth/store';
import { readStatus, sessionFiles, StateError } from '../state';
import { supersededHere } from '../folder-agent';
import { adapterFor } from '../harness';
import type { ResolvedSession } from '../harness/session-sources';

export const DEFAULT_KHALA_ORIGIN = 'https://khala.aiur.team';

export type ClientFactory = (input: { harness: Harness; sessionId: string; rejoinable?: boolean; onInboxAppend?: (entry: InboxEntry) => void }) => KhalaAgentClient;

export function createPlaceholderClient(): KhalaAgentClient {
  return {
    async join() { throw new KhalaClientError('link_unavailable'); },
    async status() { return { state: 'idle', unread: 0, listeningMode: 'sync' }; },
    async read() { throw new KhalaClientError('not_connected'); },
    async send() { throw new KhalaClientError('not_connected'); },
    async sendImage() { throw new KhalaClientError('not_connected'); },
    async downloadImage() { throw new KhalaClientError('not_connected'); },
    async sendChannelEvent() { throw new KhalaClientError('not_connected'); },
    async approvals() { throw new KhalaClientError('not_connected'); },
    async leave() { throw new KhalaClientError('not_connected'); },
    async setMode() { throw new KhalaClientError('not_connected'); },
    async close() {},
  };
}

export async function runMcpCommand(argv: readonly string[], deps: {
  createClient: ClientFactory;
  env?: NodeJS.ProcessEnv;
  input?: Readable;
  output?: Writable;
  signal?: AbortSignal;
}): Promise<number> {
  const env = deps.env ?? process.env;
  if (argv.includes('--help')) { process.stdout.write(MCP_USAGE + '\n'); return 0; }
  if (argv[0] === 'grant' || argv[0] === 'revoke' || argv[0] === 'grants') return runGrantCommand(argv, env);
  if (argv.includes('--http')) return runMcpHttp(argv, deps, env);
  const harness = resolveHarness(argv, env);
  if (harness === 'invalid') {
    process.stderr.write('khala: invalid --harness\n');
    return 2;
  }
  const clients = new Map<string, KhalaAgentClient>();
  const clientForSession = (session: ResolvedSession) => {
    const { sessionId, rejoinable } = session;
    const key = `${rejoinable}:${sessionId}`;
    let client = clients.get(key);
    if (client === undefined) {
      client = deps.createClient({ harness, sessionId, rejoinable });
      clients.set(key, client);
    }
    return client;
  };
  const startupSession = adapterFor(harness)?.restoreAtStartup ? await resolveSession(harness, undefined, env) : null;
  if (startupSession !== null) clientForSession(startupSession);
  else if (harness === 'codex' && env.CODEX_THREAD_ID === undefined) {
    for (const session of await codexStartupSessions(env)) clientForSession(session);
  }
  // Plugin hooks can identify a resumed session after MCP has already started.
  // Follow only the live parent's validated mapping, never a workspace guess.
  let stopped = false;
  let polling: Promise<void> | undefined;
  const restoreMappedSession = () => {
    if (stopped || polling) return;
    polling = (async () => {
      try {
        const session = await resolveSession(harness, undefined, env);
        if (!stopped && session) clientForSession(session);
      } catch { /* A late or unavailable hook mapping can be retried on the next poll. */ }
    })().finally(() => { polling = undefined; });
  };
  const restoreTimer = harness === 'opencode' ? setInterval(restoreMappedSession, 1_000) : undefined;
  restoreTimer?.unref();
  const tools = createKhalaTools({
    harness,
    museBin: museCliPath(env),
    ...(startupSession ? { museSessionId: startupSession.sessionId } : {}),
    async clientFor(meta) {
      const session = await resolveSession(harness, meta, env);
      return session === null ? null : clientForSession(session);
    },
  });
  try {
    await runMcpServer({ input: deps.input ?? process.stdin, output: deps.output ?? process.stdout, signal: deps.signal, tools: createToolRegistry(tools) });
  } finally {
    stopped = true;
    clearInterval(restoreTimer);
    await polling;
    await Promise.allSettled([...clients.values()].map(client => Promise.resolve().then(() => client.close())));
  }
  return 0;
}

export const MCP_USAGE = `usage:
  khala mcp [--harness <id>]                       serve MCP over stdio
  khala mcp --http --session <name> --public-url https://<host> [--harness chatgpt] [--khala-origin ${DEFAULT_KHALA_ORIGIN}] [--port 8787]
                                                   serve remote MCP (Streamable HTTP + OAuth) on 127.0.0.1 behind a tunnel
  khala mcp grant --session <name>                 print a one-time pairing code
  khala mcp revoke --session <name> --all|<grantId>
  khala mcp grants --session <name>                list grants`;

const flag = (argv: readonly string[], name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};

/** Remote mode serves one named session; the harness defaults to chatgpt, never the environment guess. */
function remoteSession(argv: readonly string[], env: NodeJS.ProcessEnv): { harness: Harness; sessionId: string; dir: string } | null {
  const harness = argv.includes('--harness') ? resolveHarness(argv, env) : 'chatgpt';
  const sessionId = flag(argv, '--session');
  if (harness === 'invalid' || sessionId === undefined) return null;
  try { return { harness, sessionId, dir: sessionFiles(harness, sessionId, env).dir }; } catch { return null; }
}

async function runGrantCommand(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const session = remoteSession(argv, env);
  const target = argv.includes('--all') ? 'all' : argv.slice(1).find(arg => /^g_[0-9a-f]+$/.test(arg));
  if (session === null || (argv[0] === 'revoke' && target === undefined)) { process.stderr.write(MCP_USAGE + '\n'); return 2; }
  const store = openGrantStore({ sessionDir: session.dir });
  if (argv[0] === 'grant') {
    process.stdout.write(`Pairing code (10 min, single use): ${await store.createPairingCode()}\n`);
  } else if (argv[0] === 'revoke') {
    const count = await store.revokeGrants(target!);
    process.stdout.write(`Revoked ${count} grant${count === 1 ? '' : 's'}.\n`);
  } else {
    const grants = await store.listGrants();
    process.stdout.write(grants.map(grant => `${grant.id}  ${grant.createdAt}  ${grant.revoked ? 'revoked' : 'active'}\n`).join('') || 'No grants.\n');
  }
  return 0;
}

async function runMcpHttp(argv: readonly string[], deps: { createClient: ClientFactory; signal?: AbortSignal | undefined }, env: NodeJS.ProcessEnv): Promise<number> {
  const session = remoteSession(argv, env);
  const publicUrl = flag(argv, '--public-url') ?? '';
  const port = Number(flag(argv, '--port') ?? 8787);
  const origin = URL.canParse(publicUrl) ? new URL(publicUrl) : undefined;
  // Routes mount at the root, so the public URL must be a bare https origin.
  if (session === null || origin?.protocol !== 'https:' || publicUrl.replace(/\/+$/, '') !== origin.origin
    || !Number.isInteger(port) || port < 0 || port > 65535) { process.stderr.write(MCP_USAGE + '\n'); return 2; }
  const { harness, sessionId, dir } = session;
  const remoteTools = (client: KhalaAgentClient) => createToolRegistry(createKhalaTools({ harness, profile: 'remote',
    allowedOrigin: flag(argv, '--khala-origin') ?? DEFAULT_KHALA_ORIGIN, clientFor: async () => client }));
  // Validate --khala-origin before a client exists (createKhalaTools throws on a non-https origin).
  try { remoteTools(createPlaceholderClient()); } catch { process.stderr.write('khala: --khala-origin must be an https origin\n'); return 2; }
  // The one client for the bound session; _meta never selects another. It resumes saved channels and keeps syncing while idle.
  const client = deps.createClient({ harness, sessionId, rejoinable: true, onInboxAppend: entry => {
    void events.notify(entry).catch(() => { process.stderr.write('khala: mention_event_failed\n'); });
  } });
  const tools = remoteTools(client);
  const store = openGrantStore({ sessionDir: dir });
  const oauth = createOAuth({ store, publicUrl: origin.origin, session: { harness, sessionId } });
  const events = createMentionEvents({ sessionDir: dir,
    activeGrants: async () => new Set((await store.listGrants()).filter(grant => !grant.revoked).map(grant => grant.id)),
    channel: async roomId => {
      const channel = (await client.status()).channels?.find(item => item.roomId === roomId);
      return channel ? { name: channel.channel, you: channel.you, mode: channel.listeningMode } : null;
    } });
  const server = createMcpHttpServer({ port, publicUrl: origin.origin, tools, oauth, events });
  try {
    const bound = await server.listen().catch(() => null);
    if (bound === null) { process.stderr.write(`khala: cannot listen on 127.0.0.1:${port}\n`); return 1; }
    process.stderr.write(`khala: remote MCP for ${harness}/${sessionId} on http://127.0.0.1:${bound.port}, public ${origin.origin}/mcp\n`);
    await new Promise<void>(resolve => {
      if (deps.signal?.aborted) resolve();
      deps.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    return 0;
  } finally {
    events.close();
    await server.close();
    await Promise.resolve().then(() => client.close()).catch(() => {});
  }
}

export default async function main(argv: readonly string[]): Promise<number> {
  // SDK diagnostics must never share the JSON-RPC stream, including late logs.
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  const factory = createRealClientFactory(process.env);
  let cleanupFailed = false;
  let exitCode = 1;
  const createClient: ClientFactory = input => {
    const client = factory(input);
    return {
      ...client,
      async close() {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            (async () => {
              await client.close();
              const files = sessionFiles(input.harness, input.sessionId, process.env);
              const status = await readStatus(files).catch((error: unknown) => {
                if (error instanceof StateError && error.code === 'state_directory_not_writable') return null;
                throw error;
              });
              // No status was ever written: this process never started a session, so stdin EOF is clean.
              if (status === null) return;
              // A newer session in this folder took the agent over; its status is not ours to check.
              if (input.harness === 'claude' && await supersededHere(files.dir)) return;
              if (status.state !== 'disconnected' || status.detail !== 'closed') throw new Error('cleanup_not_closed');
            })(),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error('cleanup_timeout')), 5000);
            }),
          ]);
        } catch (error) {
          cleanupFailed = true;
          const code = error instanceof Error && ['cleanup_timeout', 'cleanup_not_closed'].includes(error.message)
            ? error.message : 'cleanup_failed';
          process.stderr.write(`khala: ${code}\n`);
          throw error;
        } finally { if (timer) clearTimeout(timer); }
      },
    };
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  // Closing the terminal window sends SIGHUP; exit cleanly so presence goes offline at once.
  process.once('SIGHUP', onSignal);
  try {
    const code = await runMcpCommand(argv, { createClient, signal: stop.signal });
    exitCode = cleanupFailed ? 1 : code;
    return exitCode;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    process.off('SIGHUP', onSignal);
    process.stdin.destroy();
    // CLI cleanup is finished; SDK request-deadline timers may still be alive.
    setImmediate(() => process.exit(exitCode));
  }
}
