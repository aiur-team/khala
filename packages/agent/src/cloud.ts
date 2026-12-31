import { spawn } from 'node:child_process';
import { Console } from 'node:console';
import { createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Writable } from 'node:stream';
import { ensureStateDir, sessionFiles, StateError } from './state';
import { resolveSession } from './mcp/session-id';
import { createKhalaTools } from './mcp/tools';
import { createRealClientFactory } from './mcp/wiring';
import type { KhalaAgentClient } from './client';
import type { McpTool } from './mcp/tool';

/**
 * `khala cloud <command>`: the Codex Cloud bridge. Each command is a thin client of one
 * persistent background server per Codex thread (auto-started, unix socket in that thread's
 * private state directory), which keeps the Khala session alive across calls and runs the same
 * MCP tool layer as `khala mcp`. A managed Codex Cloud chat cannot load MCP servers added in
 * its executor, so this is how it uses Khala without hand-written JSON-RPC.
 */
export const CLOUD_USAGE = 'usage: khala cloud status|join [<link>]|read|send <text>|event|leave <channel>|set-mode <mode>|stop [--name value ...] or [\'{"json":"arguments"}\']';
const TOOLS = ['status', 'join', 'read', 'send', 'event', 'leave', 'set-mode'];
const POSITIONAL: Record<string, string> = { join: 'link', send: 'text', leave: 'channel', 'set-mode': 'mode' };
const START_TIMEOUT_MS = 15_000;

type Request = { tool: string; args: Record<string, unknown> };
type Reply = { result: unknown; isError: boolean };

/** Invites, confirmation links and credentials never reach the bridge log. */
export function redact(text: string): string {
  return text
    .replace(/https?:\/\/[^\s"'<>]*\/(?:join\/[A-Za-z0-9_-]+|agent\/confirm\?[^\s"'<>]*)/giu, '[redacted-url]')
    .replace(/\b(?:joinId|pollSecret|rejoinSecret|accessToken|access_token)(["']?\s*[:=]\s*["']?)[^\s"'&,}]+/giu, (match, separator: string) => match.slice(0, match.indexOf(separator)) + separator + '[redacted]')
    .replace(/\bBearer\s+\S+/giu, 'Bearer [redacted]')
    .replace(/\bsyt_[A-Za-z0-9_-]+/gu, '[redacted]');
}

const camel = (flag: string) => flag.replace(/-([a-z])/gu, (_match, letter: string) => letter.toUpperCase());
function value(raw: string): unknown {
  if (/^(?:-?\d+|true|false)$/u.test(raw) || /^[[{]/u.test(raw)) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}
export function parseCloudArgs(argv: readonly string[]): Request | 'stop' | null {
  const [command = '', ...rest] = argv;
  if (command === 'stop' && rest.length === 0) return 'stop';
  if (!TOOLS.includes(command)) return null;
  const tool = command === 'set-mode' ? 'set_mode' : command;
  if (rest.length === 1 && rest[0]!.startsWith('{')) {
    try {
      const args = JSON.parse(rest[0]!) as unknown;
      return typeof args === 'object' && args !== null && !Array.isArray(args) ? { tool, args: args as Record<string, unknown> } : null;
    } catch { return null; }
  }
  const args: Record<string, unknown> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token.startsWith('--') && token.length > 2) {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--')) args[camel(token.slice(2))] = true;
      else { args[camel(token.slice(2))] = value(next); i++; }
    } else if (POSITIONAL[command] && !Object.hasOwn(args, POSITIONAL[command])) args[POSITIONAL[command]] = token;
    else return null;
  }
  return { tool, args };
}

function socketPath(dir: string): string { return path.join(dir, 'bridge.sock'); }

function request(socket: string, message: Request | { tool: 'stop' }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const connection = net.connect(socket);
    let text = '';
    connection.setEncoding('utf8');
    connection.on('connect', () => connection.end(JSON.stringify(message) + '\n'));
    connection.on('data', chunk => { text += chunk; });
    connection.on('error', reject);
    connection.on('close', () => {
      try { resolve(JSON.parse(text) as Reply); } catch { reject(Object.assign(new Error('bridge_closed'), { code: 'EBRIDGE' })); }
    });
  });
}

/** Starts the background server for this thread unless one already answers. */
async function connect(socket: string, message: Request | { tool: 'stop' }, env: NodeJS.ProcessEnv, start: boolean): Promise<Reply | null> {
  try { return await request(socket, message); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!['ENOENT', 'ECONNREFUSED'].includes(code ?? '')) throw error;
    if (!start) return null;
  }
  // The entry script re-runs itself as the server; with the env (CODEX_THREAD_ID, proxy) inherited.
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'cloud', 'serve'], { env, detached: true, stdio: 'ignore' });
  child.unref();
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 100));
    try { return await request(socket, message); } catch (error) {
      if (Date.now() > deadline || !['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}

async function threadDir(env: NodeJS.ProcessEnv): Promise<{ dir: string; sessionId: string; rejoinable: boolean } | { error: Record<string, unknown> }> {
  const session = env.CODEX_THREAD_ID ? await resolveSession('codex', undefined, env) : null;
  if (!session) return { error: { error: 'session_unknown', hint: 'Run khala cloud inside the Codex thread: it needs the CODEX_THREAD_ID Codex sets. Never invent a session ID.' } };
  const { dir } = sessionFiles('codex', session.sessionId, env);
  try { await ensureStateDir(dir); } catch (error) {
    if (error instanceof StateError) return { error: { ...error.extra, error: error.code === 'state_directory_not_writable' ? error.code : 'internal_error' } };
    throw error;
  }
  return { dir, sessionId: session.sessionId, rejoinable: session.rejoinable };
}

/** Serves until `stop`. Returns false without serving when another server already owns the socket. */
export async function runCloudServer(input: { socket: string; start: () => { tools: readonly McpTool[]; client: Pick<KhalaAgentClient, 'close'> }; log?: (line: string) => void }): Promise<boolean> {
  let tools = new Map<string, McpTool>();
  const log = input.log ?? (() => {});
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  // Clients half-close after their request line; keep the reply side open until it is written.
  const server = net.createServer({ allowHalfOpen: true }, connection => {
    let text = '';
    connection.setEncoding('utf8');
    connection.on('error', () => {});
    connection.on('data', chunk => {
      text += chunk;
      const newline = text.indexOf('\n');
      if (newline === -1) return;
      void (async () => {
        let reply: Reply;
        try {
          const message = JSON.parse(text.slice(0, newline)) as Request;
          if (message.tool === 'stop') { reply = { result: { stopped: true }, isError: false }; connection.end(JSON.stringify(reply)); stop(); return; }
          const tool = tools.get(message.tool);
          const response = tool && typeof message.args === 'object' && message.args !== null
            ? await tool.call(message.args, { id: 1, notification: false, meta: undefined }) : undefined;
          const result = response?.result as { structuredContent?: unknown; isError?: boolean } | undefined;
          reply = result ? { result: result.structuredContent, isError: result.isError === true } : { result: { error: 'invalid_params', usage: CLOUD_USAGE }, isError: true };
        } catch {
          reply = { result: { error: 'internal_error' }, isError: true };
        }
        connection.end(JSON.stringify(reply));
      })();
    });
  });
  const listen = () => new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(input.socket, resolve); });
  try { await listen(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    // Another server already answers for this thread (a concurrent first call): leave it alone.
    if (await request(input.socket, { tool: 'stop-probe', args: {} }).then(() => true, () => false)) return false;
    await fs.unlink(input.socket).catch(() => {});
    await listen();
  }
  await fs.chmod(input.socket, 0o600);
  // Only the socket's owner starts the session, so two first calls never rejoin twice.
  const started = input.start();
  tools = new Map(started.tools.map(tool => [tool.name, tool]));
  log(JSON.stringify({ ok: true, bridge: 'listening', pid: process.pid }) + '\n');
  await stopped;
  await new Promise(resolve => server.close(resolve));
  await started.client.close().catch(() => log(JSON.stringify({ ok: false, warning: 'bridge_cleanup_failed' }) + '\n'));
  await fs.unlink(input.socket).catch(() => {});
  return true;
}

async function serve(env: NodeJS.ProcessEnv): Promise<number> {
  const thread = await threadDir(env);
  if ('error' in thread) return 1;
  const logFile = createWriteStream(path.join(thread.dir, 'bridge.log'), { flags: 'a', mode: 0o600 });
  const log = (line: string) => { logFile.write(redact(line)); };
  // SDK diagnostics and wake warnings go to the private log, never to a terminal or the socket.
  const sink = new Writable({ write(chunk, _encoding, done) { log(String(chunk)); done(); } });
  globalThis.console = new Console({ stdout: sink, stderr: sink });
  process.stderr.write = ((chunk: string | Uint8Array) => { log(String(chunk)); return true; }) as typeof process.stderr.write;
  const socket = socketPath(thread.dir);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => { void request(socket, { tool: 'stop' }).catch(() => {}); });
  let code = 0;
  try {
    await runCloudServer({ socket, log, start: () => {
      const client = createRealClientFactory(env)({ harness: 'codex', sessionId: thread.sessionId, rejoinable: thread.rejoinable });
      return { client, tools: createKhalaTools({ harness: 'codex', clientFor: () => client }) };
    } });
  } catch (error) {
    log(JSON.stringify(bridgeFailure(error, socket)) + '\n');
    code = 1;
  }
  await new Promise(resolve => logFile.end(resolve));
  // SDK timers may linger after close; the session is already recorded closed.
  setImmediate(() => process.exit(code));
  return code;
}

/** One fixed-shape log line: only a system code, never the message (it could carry an invite or token). */
export function bridgeFailure(error: unknown, socket: string): Record<string, unknown> {
  const raw = (error as { code?: unknown } | null)?.code;
  const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]+$/u.test(raw) ? raw : undefined;
  const length = Buffer.byteLength(socket);
  if (length > (process.platform === 'darwin' ? 103 : 107)) {
    return { ok: false, error: 'socket_path_too_long', ...(code ? { code } : {}), length,
      hint: 'The bridge socket path exceeds the unix socket limit. Set XDG_STATE_HOME to a shorter private directory.' };
  }
  if (code === 'EPERM' || code === 'EACCES') {
    return { ok: false, error: 'socket_permission_denied', code,
      hint: 'This environment denied the local bridge connection. Use a supported MCP transport or an environment that permits the bridge; do not change sandbox permissions.' };
  }
  return { ok: false, error: 'bridge_failed', ...(code ? { code } : {}) };
}

export default async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const print = (value: unknown) => { process.stdout.write(JSON.stringify(value) + '\n'); };
  if (argv[0] === 'serve' && argv.length === 1) return serve(env);
  const parsed = parseCloudArgs(argv);
  if (parsed === null) { process.stderr.write(CLOUD_USAGE + '\n'); return 2; }
  const thread = await threadDir(env);
  if ('error' in thread) { print(thread.error); return 1; }
  const socket = socketPath(thread.dir);
  try {
    if (parsed === 'stop') {
      const reply = await connect(socket, { tool: 'stop' }, env, false);
      print(reply?.result ?? { stopped: false, reason: 'not_running' });
      return 0;
    }
    const reply = await connect(socket, parsed, env, true);
    print(reply!.result);
    return reply!.isError ? 1 : 0;
  } catch (error) {
    // The client may hit the socket limit itself (EINVAL on connect) before any server writes a log.
    const failure = bridgeFailure(error, socket);
    const last = (await fs.readFile(path.join(thread.dir, 'bridge.log'), 'utf8').catch(() => '')).trim().split('\n').at(-1);
    print({ error: 'bridge_unavailable', hint: `The Khala Cloud bridge did not start; see ${path.join(thread.dir, 'bridge.log')}.`,
      ...(['socket_path_too_long', 'socket_permission_denied'].includes(String(failure.error)) ? { reason: failure.error, remedy: failure.hint } : {}), ...(last ? { lastLog: redact(last) } : {}) });
    return 1;
  }
}
